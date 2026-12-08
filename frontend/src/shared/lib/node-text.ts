import { isValidElement, type ReactNode } from 'react'

/**
 * The plain text a React subtree renders, for a copy button that has to hand
 * over what the user sees.
 *
 * Read from the tree rather than from the DOM because the text is not always
 * a plain string by the time it gets here: react-markdown hands a fenced
 * block's `pre` its `code` as an element, and `Trans` clones a `<Code>` with
 * whatever children the translation supplies.
 */
export function nodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number' || typeof node === 'bigint') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children)
  return ''
}
