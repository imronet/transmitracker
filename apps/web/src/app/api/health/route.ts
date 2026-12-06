import { NextResponse } from "next/server";
import { createServiceHealth } from "@transmitracker/core";

export function GET() {
  const health = createServiceHealth("web");
  return NextResponse.json(health, { status: 200 });
}
