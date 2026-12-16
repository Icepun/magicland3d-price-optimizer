import type { PrinterConfig } from "@/generated/prisma/client";

// Yeni bir sütun eklendiğinde dışa aktarım ve ayar yanıtları kendiliğinden genişlemesin.
export const printerPublicSelect = {
  id: true, name: true, brand: true, model: true, type: true, host: true,
  port: true, accent: true, serial: true, enabled: true, sortOrder: true,
  createdAt: true, updatedAt: true,
} as const satisfies Partial<Record<keyof PrinterConfig, true>>;

type PortablePrinter = Pick<PrinterConfig, keyof typeof printerPublicSelect>;
export function portablePrinter(row: PortablePrinter): PortablePrinter {
  return Object.fromEntries(
    (Object.keys(printerPublicSelect) as (keyof PortablePrinter)[]).map(k => [k, row[k]])
  ) as PortablePrinter;
}

export function printerSettings(row: PrinterConfig) {
  return { ...portablePrinter(row), hasAccessCode: Boolean(row.accessCode?.trim()) };
}

type Endpoint = Pick<PrinterConfig, "type" | "host" | "port" | "serial">;
export function samePrinterEndpoint(current: Endpoint, next: Partial<Endpoint>): boolean {
  return current.type === "bambu" &&
    (next.type === undefined || next.type === current.type) &&
    (next.host === undefined || next.host === current.host) &&
    (next.port === undefined || next.port === current.port) &&
    (next.serial === undefined || next.serial === current.serial);
}
