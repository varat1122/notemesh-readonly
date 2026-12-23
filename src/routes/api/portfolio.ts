import type { APIEvent } from "@solidjs/start/server";
import { handleMcpPost, handleMcpOtherMethod } from "~/server/mcp/endpoint-route";
import { portfolioEnabled } from "~/server/portfolio/store";
const off = () => new Response(JSON.stringify({ error: "portfolio_not_enabled" }), { status: 404, headers: { "Content-Type": "application/json" } });
export const POST = (event: APIEvent) => portfolioEnabled() ? handleMcpPost(event, "portfolio") : off();
export const GET = (event: APIEvent) => portfolioEnabled() ? handleMcpOtherMethod(event, "portfolio") : off();
export const DELETE = (event: APIEvent) => portfolioEnabled() ? handleMcpOtherMethod(event, "portfolio") : off();
