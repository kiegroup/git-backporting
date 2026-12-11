import nock from "nock";

let unmatched: string[] = [];
const recordUnmatched = (request: { method?: string; path?: string; host?: string }) => {
  unmatched.push(`${request.method} ${request.host ?? ""}${request.path}`);
};

beforeAll(() => {
  if (!nock.isActive()) {
    throw new Error("Nock is inactive. Unset NOCK_OFF before running tests.");
  }
  nock.disableNetConnect();
  nock.emitter.on("no match", recordUnmatched);
});

beforeEach(() => {
  unmatched = [];
});

afterEach(() => {
  const pending = nock.pendingMocks();
  nock.abortPendingRequests();
  nock.cleanAll();
  expect({ pending, unmatched }).toEqual({ pending: [], unmatched: [] });
});

afterAll(() => {
  nock.emitter.removeListener("no match", recordUnmatched);
  nock.enableNetConnect();
});
