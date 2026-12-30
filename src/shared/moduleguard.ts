interface ModuleTarget { key: string; info: { moduleId?: string } }

/** true only if `moduleId` is the module of the target that was asked, and that target is still the active one */
export function isActiveModule(asked: ModuleTarget | null, active: ModuleTarget | null, moduleId: unknown): moduleId is string {
  return !!asked && !!active && asked.key === active.key && !!moduleId && moduleId === asked.info.moduleId && moduleId === active.info.moduleId;
}
