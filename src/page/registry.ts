/**
 * Every operation on the private instance list. Page scripts can replace Array.prototype methods, its iterator and
 * index setters, and would receive the list or an instance (with its memory). So: index loops, own-property
 * definition, and no method calls on the list.
 */
import type { CetusInstance } from "./instance";

const define = Object.defineProperty;

export function addInstance(list: CetusInstance[], inst: CetusInstance): void {
  define(list, list.length, { value: inst, writable: true, enumerable: true, configurable: true });
}
export function eachInstance(list: CetusInstance[], fn: (inst: CetusInstance) => void): void {
  for (let i = 0; i < list.length; i++) fn(list[i]!);
}
export function findInstance(list: CetusInstance[], id: unknown): CetusInstance | null {
  for (let i = 0; i < list.length; i++) if (list[i]!.id === id) return list[i]!;
  return null;
}
/** the instance with the most memory, or null if none has memory */
export function largestInstance(list: CetusInstance[]): CetusInstance | null {
  let best: CetusInstance | null = null, size = -1;
  for (let i = 0; i < list.length; i++) {
    const m = list[i]!.memory;
    if (m && m.buffer.byteLength > size) { best = list[i]!; size = m.buffer.byteLength; }
  }
  return best;
}
