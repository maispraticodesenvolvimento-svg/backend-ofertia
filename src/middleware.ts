import { NextRequest, NextResponse } from "next/server";
import { allowedOrigin as matchOrigin } from "@/lib/frontend-origin";

export function middleware(request: NextRequest) {
  const allowedOrigin = matchOrigin(request.headers.get("origin"));

  if (request.method === "OPTIONS") {
    const response = new NextResponse(null, { status: 204 });
    if (allowedOrigin) addCorsHeaders(response, allowedOrigin);
    return response;
  }

  const response = NextResponse.next();
  if (allowedOrigin) addCorsHeaders(response, allowedOrigin);
  return response;
}

function addCorsHeaders(response: NextResponse, origin: string) {
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "Content-Type");
  response.headers.set("Access-Control-Allow-Credentials", "true");
  response.headers.set("Access-Control-Max-Age", "86400");
  response.headers.set("Vary", "Origin");
}

export const config = { matcher: "/api/:path*" };
