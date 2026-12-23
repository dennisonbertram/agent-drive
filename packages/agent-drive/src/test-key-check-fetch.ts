// Test helper: answers the client's pre-write drive-key check (an empty drive, so nothing to
// check) and passes every other request through untouched, so mocked request sequences and
// call counts keep describing the write itself.
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const isKeyCheckRequest = (input: RequestInfo | URL) => {
  const url = String(input);
  return (
    /\/drives\/[^/]+\/search\?limit=5$/u.test(url) || /\/drives\/[^/]+\/trace-inbox$/u.test(url)
  );
};

export function answerKeyCheck<T extends Fetch>(fetcher: T): Fetch {
  return async (input, init) => {
    if (isKeyCheckRequest(input)) {
      return String(input).endsWith('/trace-inbox')
        ? Response.json({ inbox: null })
        : Response.json({ items: [], nextCursor: null });
    }
    return fetcher(input, init);
  };
}
