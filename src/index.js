
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("IPTV HLS Engine Ready");
    }

    if (url.pathname === "/live.m3u8") {
      const id = env.HLS_PACKAGER.idFromName("channel-293");
      const stub = env.HLS_PACKAGER.get(id);

      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};

export class HlsPackager {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    return new Response(
      "HLS Packager namespace created. Waiting for packager implementation.",
      { status: 503 }
    );
  }
}
