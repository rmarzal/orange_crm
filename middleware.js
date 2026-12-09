export const config = { matcher: "/:path*" };
export default async function middleware(request) { return new Response(null, { headers: { "x-middleware-next": "1" } }); }
