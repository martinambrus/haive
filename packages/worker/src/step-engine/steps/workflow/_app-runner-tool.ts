/** Both choices use the task's environment image for a single process. Compose needs
 *  multiple services and DDEV has its own runner. */
export function usesAppRunner(tool: string): boolean {
  return tool === 'none' || tool === 'docker';
}
