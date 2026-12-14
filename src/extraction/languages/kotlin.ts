import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, findChildByType, hasChildOfType, getModifierText } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

function hasInterfaceUserType(parent: SyntaxNode): boolean {
  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    if (child?.type === 'user_type') {
      const typeId = child.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
      if (typeId?.text === 'interface') return true;
    }
  }
  return false;
}

/** Check if a node matches the `fun interface` misparse pattern */
function isFunInterfaceNode(node: SyntaxNode): boolean {
  if (!hasChildOfType(node, 'fun')) return false;
  if (hasInterfaceUserType(node)) return true;
  // Pattern 2b: user_type("interface") is inside an ERROR child
  const errorChild = findChildByType(node, 'ERROR');
  return errorChild ? hasInterfaceUserType(errorChild) : false;
}

/** Find the interface name from a misparse node (nested simple_identifier in ERROR children) */
function findNameInMisparse(node: SyntaxNode): string | null {
  // For function_declaration misparses, the real name is inside an ERROR child
  if (node.type === 'function_declaration') {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child?.type === 'ERROR') {
        const id = findChildByType(child, 'simple_identifier');
        if (id) return id.text;
      }
    }
  }
  // Fallback: direct simple_identifier child (Pattern 1: ERROR node at top level)
  return findChildByType(node, 'simple_identifier')?.text ?? null;
}

export const kotlinExtractor: LanguageExtractor = {
  functionTypes: ['function_declaration'],
  classTypes: ['class_declaration'],
  methodTypes: ['function_declaration'], // Methods are functions inside classes
  interfaceTypes: [], // Handled via classifyClassNode
  structTypes: [], // Kotlin uses data classes
  enumTypes: [], // Handled via classifyClassNode
  enumMemberTypes: ['enum_entry'],
  typeAliasTypes: ['type_alias'],
  importTypes: ['import_header'],
  callTypes: ['call_expression'],
  variableTypes: ['property_declaration'],
  fieldTypes: ['property_declaration'],
  extraClassNodeTypes: ['object_declaration'],
  nameField: 'simple_identifier',
  bodyField: 'function_body',
  visitNode: (node, ctx) => {
    // Handle Kotlin `fun interface` declarations.
    // Tree-sitter-kotlin doesn't support `fun interface` syntax (Kotlin 1.4+).
    // Skip lambda_literal bodies that were already consumed by a fun interface ERROR node
    if (node.type === 'lambda_literal') {
      const prev = node.previousSibling;
      return prev?.type === 'ERROR' && isFunInterfaceNode(prev);
    }

    if (node.type !== 'ERROR' && node.type !== 'function_declaration') return false;

    // Skip ERROR nodes that are class bodies (start with `{`)
    if (node.type === 'ERROR' && node.child(0)?.type === '{') return false;

    if (!isFunInterfaceNode(node)) return false;

    const nameText = findNameInMisparse(node);
    if (!nameText) return false;

    // Create the interface node
    const ifaceNode = ctx.createNode('interface', nameText, node);
    if (!ifaceNode) return false;

    ctx.pushScope(ifaceNode.id);

    if (node.type === 'ERROR') {
      // Pattern 1: body is in the next sibling lambda_literal
      const nextSibling = node.nextSibling;
      if (nextSibling && nextSibling.type === 'lambda_literal') {
        for (let i = 0; i < nextSibling.namedChildCount; i++) {
          const child = nextSibling.namedChild(i);
          if (child && child.type === 'statements') {
            for (let j = 0; j < child.namedChildCount; j++) {
              const stmt = child.namedChild(j);
              if (stmt) ctx.visitNode(stmt);
            }
          }
        }
      }
    }
    // Pattern 2 (function_declaration): nested classes are siblings at source_file level,
    // already visited by the normal traversal. The single abstract method is misparsed
    // and cannot be reliably recovered, but the interface node itself is the key value.

    ctx.popScope();
    return true;
  },
  paramsField: 'function_value_parameters',
  returnField: 'type',
  resolveBody: (node, _bodyField) => {
    // Prefer ERROR body (starts with `{`) over class_body to handle `fun interface` misparse
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child?.type === 'ERROR' && child.child(0)?.type === '{') return child;
      if (child && (child.type === 'function_body' || child.type === 'class_body' || child.type === 'enum_class_body')) return child;
    }
    return null;
  },
  classifyClassNode: (node) => {
    if (hasChildOfType(node, 'interface')) return 'interface';
    if (hasChildOfType(node, 'enum')) return 'enum';
    return 'class';
  },
  getReceiverType: (node, source) => {
    // Kotlin extension functions: fun Type.method() { }
    // AST: function_declaration > user_type, ".", simple_identifier
    let foundUserType: SyntaxNode | null = null;
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (!child) continue;
      if (child.type === 'user_type') foundUserType = child;
      else if (child.type === '.' && foundUserType) {
        const typeId = foundUserType.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
        return typeId ? getNodeText(typeId, source) : getNodeText(foundUserType, source);
      } else if (child.type === 'simple_identifier' || child.type === 'function_value_parameters') break;
    }
    return undefined;
  },
  getSignature: (node, source) => {
    // Kotlin function signature: fun name(params): ReturnType
    const params = getChildByField(node, 'function_value_parameters');
    const returnType = getChildByField(node, 'type');
    if (!params) return undefined;
    let sig = getNodeText(params, source);
    if (returnType) {
      sig += ': ' + getNodeText(returnType, source);
    }
    return sig;
  },
  getVisibility: (node) => {
    const text = getModifierText(node);
    if (!text) return 'public';
    if (text.includes('private')) return 'private';
    if (text.includes('protected')) return 'protected';
    if (text.includes('internal')) return 'internal';
    return 'public';
  },
  isStatic: (_node) => {
    // Kotlin doesn't have static, uses companion objects
    return false;
  },
  isAsync: (node) => {
    return getModifierText(node)?.includes('suspend') ?? false;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    const identifier = node.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
    if (identifier) {
      return { moduleName: source.substring(identifier.startIndex, identifier.endIndex), signature: importText };
    }
    return null;
  },
};
