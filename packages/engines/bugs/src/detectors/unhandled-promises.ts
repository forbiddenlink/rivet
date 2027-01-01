import type { Detection } from '@rivet/core'
import type { ASTNode, TypeInfo } from '@rivet/parsers'

/**
 * Well-known synchronous methods that lead with a `promiseMethods` word
 * (most of them with "query") as their FIRST token, so token matching alone
 * cannot tell them apart from a real promise-returning call of the same
 * shape (`db.query(...)` also tokenizes to a leading "query"). This is now
 * a fallback, not the fix: the type-based check below resolves the real
 * return type whenever type info is available and settles it correctly
 * without needing this list at all. The list only earns its keep when type
 * info is missing or unresolved (`any`/`unknown`) - e.g. these tests run the
 * detector standalone with `extractTypes: false`.
 */
const KNOWN_SYNC_METHODS = new Set([
  'querySelector',
  'querySelectorAll',
  'getElementById',
  'getElementsByClassName',
  'getElementsByTagName',
  'getElementsByName',
  'closest',
  'matches',
])

const PROMISE_METHOD_TOKENS = [
  'then',
  'finally',
  'fetch',
  'query',
  'save',
  'update',
  'delete',
  'send',
]

/** Split camelCase / snake_case / kebab-case into lowercase tokens: "fetchQuery" -> ["fetch", "query"]. */
function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase())
}

/**
 * Whether a call's resolved return type looks like a Promise/thenable.
 * Returns `undefined` (not false) when type info is missing or the type
 * resolved to `any`/`unknown` - callers must treat that as "don't know",
 * never as "definitely not a promise", or an unresolved import would read
 * as a confident negative.
 *
 * The match is anchored to the start so that a type which only mentions a
 * promise (`() => Promise<void>`, `Map<string, Promise<T>>`) is not one.
 */
function resolvedTypeIsPromise(typeInfo: TypeInfo | undefined): boolean | undefined {
  if (!typeInfo || typeInfo.isAny || typeInfo.isUnknown) {
    return undefined
  }
  return /^(?:(?:void|undefined|null)\s*\|\s*)*(?:\w+\.)*(?:promise|promiselike|thenable)\b/i.test(
    typeInfo.typeString
  )
}

function lookupTypeInfo(
  node: ASTNode,
  typeInfo: Map<string, TypeInfo> | undefined
): TypeInfo | undefined {
  if (!(typeInfo && 'range' in node.raw)) {
    return undefined
  }
  const range = (node.raw as { range?: [number, number] }).range
  return range ? typeInfo.get(`${range[0]}-${range[1]}`) : undefined
}

/** Mutable id counter passed by reference so every helper shares one sequence. */
interface IdCounter {
  n: number
}

function nextDetectionId(counter: IdCounter): string {
  return `unhandled-promise-${++counter.n}`
}

/** Calls that ignore what their callback returns, so a promise returned there is lost. */
const RESULT_IGNORING_CALLS = new Set(['forEach', 'setTimeout', 'setInterval', 'addEventListener'])

/** Whether `node` throws away the value its callback arguments return. */
function ignoresCallbackResult(node: ASTNode): boolean {
  if (node.type === 'JSXExpressionContainer') {
    return true
  }
  const calleeNode = node.children?.[0]
  return (
    node.type === 'CallExpression' &&
    calleeNode !== undefined &&
    RESULT_IGNORING_CALLS.has(getMethodName(calleeNode))
  )
}

/** Where a node sits: whether its own value, or its callbacks' return values, are thrown away. */
interface Position {
  discarded: boolean
  callbackResultIgnored: boolean
}

/**
 * Works out a child's position from its parent's. A promise floats only when
 * nothing receives it: awaiting, returning, assigning, passing it on, chaining
 * from it, and `void` all count as receiving it.
 */
function childPosition(parent: ASTNode, child: ASTNode, position: Position): Position {
  const { raw } = parent
  let discarded = false
  switch (raw.type) {
    case 'ExpressionStatement':
      discarded = true
      break
    case 'ChainExpression':
      discarded = position.discarded
      break
    case 'LogicalExpression':
      discarded = position.discarded && child.raw === raw.right
      break
    case 'ConditionalExpression':
      discarded = position.discarded && child.raw !== raw.test
      break
    case 'ArrowFunctionExpression':
      discarded = position.callbackResultIgnored && child.raw === raw.body
      break
  }
  return { discarded, callbackResultIgnored: ignoresCallbackResult(parent) }
}

function isAsyncFunctionNode(node: ASTNode): boolean {
  return (
    (node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression') &&
    node.raw.type !== 'Program' &&
    'async' in node.raw &&
    node.raw.async === true
  )
}

/**
 * Detects unhandled promises that could cause silent failures
 * Looks for promises without .catch() or try-catch in async functions
 */
export function detectUnhandledPromises(
  ast: ASTNode,
  filePath: string,
  typeInfo?: Map<string, TypeInfo>
): Detection[] {
  const detections: Detection[] = []
  visitForUnhandledPromises(
    ast,
    false,
    filePath,
    typeInfo,
    detections,
    { n: 0 },
    {
      discarded: false,
      callbackResultIgnored: false,
    }
  )
  return detections
}

/**
 * Walks the AST, pushing a Detection for each unhandled promise call and each
 * async function missing a try/catch. Split into small top-level functions
 * with guard clauses (early returns) rather than one deeply nested closure -
 * RIVET's own self-scan flagged the prior version as excessively nested,
 * too long, and too complex.
 */
/**
 * Judges a single node in isolation (not its children) and returns whatever
 * detections it produces on its own - an unhandled-promise call, or an
 * async function missing a try/catch. Split out of `visitForUnhandledPromises`
 * so that function stays under RIVET's own long-method threshold.
 */
function collectOwnDetections(
  node: ASTNode,
  filePath: string,
  typeInfo: Map<string, TypeInfo> | undefined,
  currentAsyncContext: boolean,
  counter: IdCounter,
  isDiscarded: boolean
): Detection[] {
  const found: Detection[] = []

  if (node.type === 'CallExpression' && isDiscarded) {
    const detection = checkUnhandledPromiseCall(
      node,
      filePath,
      typeInfo,
      currentAsyncContext,
      counter
    )
    if (detection) {
      found.push(detection)
    }
  }

  if (isAsyncFunctionNode(node)) {
    const detection = checkAsyncNoCatch(node, filePath, counter)
    if (detection) {
      found.push(detection)
    }
  }

  return found
}

function visitForUnhandledPromises(
  node: ASTNode,
  inAsyncContext: boolean,
  filePath: string,
  typeInfo: Map<string, TypeInfo> | undefined,
  detections: Detection[],
  counter: IdCounter,
  position: Position
): void {
  const currentAsyncContext = inAsyncContext || isAsyncFunctionNode(node)
  detections.push(
    ...collectOwnDetections(
      node,
      filePath,
      typeInfo,
      currentAsyncContext,
      counter,
      position.discarded
    )
  )

  // ASTNode carries no parent pointer, so a child's position is worked out here.
  for (const child of node.children ?? []) {
    visitForUnhandledPromises(
      child,
      currentAsyncContext,
      filePath,
      typeInfo,
      detections,
      counter,
      childPosition(node, child, position)
    )
  }
}

/**
 * Judges a single CallExpression and returns an `unhandled-promise` Detection
 * for it, or `undefined` when it isn't one.
 */
function checkUnhandledPromiseCall(
  node: ASTNode,
  filePath: string,
  typeInfo: Map<string, TypeInfo> | undefined,
  currentAsyncContext: boolean,
  counter: IdCounter
): Detection | undefined {
  const calleeNode = node.children?.find(
    (child) => child.type === 'MemberExpression' || child.type === 'Identifier'
  )
  if (!calleeNode) {
    return undefined
  }

  const methodName = getMethodName(calleeNode)
  if (!isPromiseCall(node, methodName, typeInfo)) {
    return undefined
  }
  if (hasErrorHandling(node)) {
    return undefined
  }

  return buildUnhandledPromiseDetection(
    node,
    filePath,
    methodName,
    currentAsyncContext,
    typeInfo,
    counter
  )
}

/**
 * Whether a call should be treated as an unhandled-promise candidate. The
 * resolved return type is authoritative when it is known: it confirms a
 * promise-returning call the name heuristic would have missed
 * (queryClient.execute() with no "promise-ish" name at all), and it clears a
 * name match that isn't actually one (db.query() typed to return a string,
 * or querySelector<T>() typed to return an Element). Only fall back to the
 * name-token heuristic when the type is unresolved (`any`/`unknown`) or
 * unavailable.
 */
function isPromiseCall(
  node: ASTNode,
  methodName: string,
  typeInfo: Map<string, TypeInfo> | undefined
): boolean {
  const typeIsPromise = resolvedTypeIsPromise(lookupTypeInfo(node, typeInfo))
  if (typeIsPromise !== undefined) {
    return typeIsPromise
  }
  const tokens = nameTokens(methodName)
  return (
    !KNOWN_SYNC_METHODS.has(methodName) && PROMISE_METHOD_TOKENS.some((m) => tokens.includes(m))
  )
}

function buildUnhandledPromiseDetection(
  node: ASTNode,
  filePath: string,
  methodName: string,
  currentAsyncContext: boolean,
  typeInfo: Map<string, TypeInfo> | undefined,
  counter: IdCounter
): Detection {
  const typeIsPromise = resolvedTypeIsPromise(lookupTypeInfo(node, typeInfo))
  return {
    id: nextDetectionId(counter),
    ruleId: 'unhandled-promise',
    filePath,
    loc: {
      start: { line: node.loc?.start.line || 0, column: node.loc?.start.column || 0 },
      end: { line: node.loc?.end.line || 0, column: node.loc?.end.column || 0 },
    },
    severity: 'high',
    category: 'bugs',
    message: 'Unhandled promise: promise result not awaited or caught',
    metadata: {
      pattern: 'unhandled-promise',
      method: methodName,
      detectionBasis: typeIsPromise === true ? 'resolved-type' : 'name-heuristic',
      explanation:
        'Promises that are not awaited or caught can fail silently, making debugging difficult.',
      recommendation: currentAsyncContext
        ? 'Use await or add .catch() to handle errors'
        : 'Add .catch() to handle promise rejection',
    },
  }
}

/** Detects an async function with an await but no surrounding try/catch. */
function checkAsyncNoCatch(
  node: ASTNode,
  filePath: string,
  counter: IdCounter
): Detection | undefined {
  const bodyNode = node.children?.find((child) => child.type === 'BlockStatement')
  if (!bodyNode || hasTryCatch(bodyNode) || !containsAwait(bodyNode)) {
    return undefined
  }

  return {
    id: nextDetectionId(counter),
    ruleId: 'async-no-catch',
    filePath,
    loc: {
      start: { line: node.loc?.start.line || 0, column: node.loc?.start.column || 0 },
      end: { line: node.loc?.end.line || 0, column: node.loc?.end.column || 0 },
    },
    severity: 'medium',
    category: 'bugs',
    message: 'Async function with await but no try-catch block',
    metadata: {
      pattern: 'async-no-catch',
      explanation:
        'Async functions with await statements should handle potential errors with try-catch.',
      recommendation: 'Wrap await calls in try-catch or ensure caller handles errors',
    },
  }
}

function getMethodName(node: ASTNode): string {
  if (node.type === 'Identifier' && node.raw.type === 'Identifier') {
    return node.raw.name
  }
  if (node.type === 'MemberExpression' && node.children) {
    // Get the LAST identifier which is the method name (e.g., query in db.query)
    const identifiers = node.children.filter((child) => child.type === 'Identifier')
    const propertyNode = identifiers[identifiers.length - 1]
    if (propertyNode && propertyNode.raw.type === 'Identifier') {
      return propertyNode.raw.name
    }
  }
  return ''
}

/** Whether the call ends in `.catch()`, or in a `.finally()` that follows one. */
function hasErrorHandling(node: ASTNode): boolean {
  const calleeNode = node.children?.find((child) => child.type === 'MemberExpression')
  if (!calleeNode) {
    return false
  }
  const methodName = getMethodName(calleeNode)
  if (methodName === 'catch') {
    return true
  }
  const receiver = calleeNode.children?.find((child) => child.type === 'CallExpression')
  return methodName === 'finally' && receiver !== undefined && hasErrorHandling(receiver)
}

function hasTryCatch(node: ASTNode): boolean {
  if (node.type === 'TryStatement') {
    return true
  }
  if (node.children) {
    return node.children.some((child) => hasTryCatch(child))
  }
  return false
}

function containsAwait(node: ASTNode): boolean {
  if (node.type === 'AwaitExpression') {
    return true
  }
  if (node.children) {
    return node.children.some((child) => containsAwait(child))
  }
  return false
}
