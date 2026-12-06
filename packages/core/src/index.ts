import { z } from "zod";

export const CORE_VERSION = "0.1.0";

export type ArchitecturePlane = "web" | "db" | "worker";

export const ServiceHealthSchema = z.object({
  status: z.enum(["ok", "degraded", "down"]),
  service: z.string().min(1),
  version: z.string().min(1),
  timestamp: z.string().datetime()
});

export type ServiceHealth = z.infer<typeof ServiceHealthSchema>;

export function createServiceHealth(service: string): ServiceHealth {
  return ServiceHealthSchema.parse({
    status: "ok",
    service,
    version: CORE_VERSION,
    timestamp: new Date().toISOString()
  });
}
