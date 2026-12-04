import { NextResponse } from "next/server";

// Retired legacy NextAuth route: authentication exclusively uses Supabase Auth.
export async function GET() {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export async function POST() {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
