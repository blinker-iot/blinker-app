// Ionic keeps device pages alive behind the generator. Never replace an
// in-progress original edit, even if two pages reference the same device.
const editing = new Map<object, string>();

export function markOriginalEditing(owner: object, logicalDeviceId?: string): void {
  if (logicalDeviceId) editing.set(owner, logicalDeviceId);
  else editing.delete(owner);
}

export function isOriginalEditing(logicalDeviceId: string): boolean {
  for (const id of editing.values()) if (id === logicalDeviceId) return true;
  return false;
}
