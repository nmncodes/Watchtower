import { prisma } from "@/lib/prisma";

export async function detectCycle(
  monitorId: string,
  newDependencyIds: string[]
): Promise<boolean> {
  // If no dependencies, no cycle // by claude
  if (newDependencyIds.length === 0) return false;

  // Set of monitors we've visited to detect cycles
  const visited = new Set<string>();
  const stack = [...newDependencyIds];

  while (stack.length > 0) {
    const currentId = stack.pop()!;
    
    // Cycle detected
    if (currentId === monitorId) {
      return true;
    }

    if (!visited.has(currentId)) {
      visited.add(currentId);
      
      const currentMonitor = await prisma.monitor.findUnique({
        where: { id: currentId },
        include: { dependencies: { select: { id: true } } },
      });

      if (currentMonitor && currentMonitor.dependencies.length > 0) {
        stack.push(...currentMonitor.dependencies.map((d) => d.id));
      }
    }
  }

  return false;
}

/** Dependencies can only point at the caller's own monitors. */
export async function ownsAllMonitors(userId: string, ids: string[]): Promise<boolean> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return true;
  const owned = await prisma.monitor.count({ where: { userId, id: { in: unique } } });
  return owned === unique.length;
}
