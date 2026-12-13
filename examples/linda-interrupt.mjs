// Exit only in the child process after a successful board response, before its caller can save it.
export function exitBeforeReply(path, kind) {
  const preload = `
    const request = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await request(url, options);
      if (response.ok && new URL(url).pathname.endsWith(${JSON.stringify(path)}) &&
          (${!kind} || JSON.parse(options.body).payload.kind === ${JSON.stringify(kind)})) {
        process.exit(75);
      }
      return response;
    };
  `;
  return ["--import", "data:text/javascript," + encodeURIComponent(preload)];
}
