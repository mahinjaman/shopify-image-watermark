import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.public.appProxy(request);

  return Response.json({
    ok: true,
    shop: session?.shop ?? null,
    hasOfflineSession: Boolean(session),
  });
}
