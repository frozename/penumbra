export function seatAllowsProject(
  ids: readonly string[] | undefined,
  projectId?: string | null,
): boolean {
  return ids === undefined || (typeof projectId === "string" && ids.includes(projectId));
}
