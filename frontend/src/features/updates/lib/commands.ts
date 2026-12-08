// The terminal commands the page tells an operator to run. The frontend does
// not know where the checkout lives (UpdateState carries no path), so these
// are the installer's documented defaults (README.md, "Updating"); a copied
// command on a differently-installed box fails loudly rather than doing harm.
export const CHECKOUT_DIR = '/opt/agentoo'
export const INSTALL_COMMAND = 'sudo /opt/agentoo/install.sh'
export const UPDATER_PATH_STATUS_COMMAND = 'systemctl status agentoo-update.path'
export const UPDATE_LOG_DIR = '/var/log/agentoo/update'

/** Where the updater wrote a run's log, which the API's log tail is the end of. */
export function logPath(runId: string): string {
  return `${UPDATE_LOG_DIR}/${runId}.log`
}

// A branch name comes from a root-owned config file and may legally contain
// characters a shell treats specially (`$`, `;`, `&`), and this string is one
// the reader copies into a root-adjacent terminal.
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9._/-]+$/.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function gitStatusCommand(): string {
  return `git -C ${CHECKOUT_DIR} status`
}

export function gitSwitchCommand(branch: string): string {
  return `git -C ${CHECKOUT_DIR} switch ${shellQuote(branch)}`
}
