# HTTP client (`mongo-edge-pool/http`)

`mongoEdgeHttp` talks to [mep-server](../server/README.md), the self-hosted runtime, over HTTPS with BSON
bodies. It works anywhere `fetch` exists.

```js
import { BSON } from 'mongodb'; // or: import * as BSON from 'bson'
import { mongoEdgeHttp } from 'mongo-edge-pool/http';

const edge = mongoEdgeHttp({ url: env.MEP_URL, token: env.MEP_TOKEN, bson: BSON, timeoutMs: 5000 });
const users = edge.db('app').collection('users');
const user = await users.findOne({ _id: id });
const page = await users.find({ active: true }, { sort: { createdAt: -1 }, limit: 20 });
```

| Option | Default | Meaning |
|---|---|---|
| `url` | required | mep-server base URL. |
| `token` | none | Bearer token (`MEP_TOKEN`). |
| `bson` | required | `BSON` from `mongodb`, or the `bson` package. |
| `timeoutMs` | `10000` | Budget per call. The server never starts work past it. |
| `queueMs` | the server's `MEP_QUEUE_MS` | The longest a call waits for a server slot. |

## Errors (nothing is retried automatically)

| Error | Meaning | What to do |
|---|---|---|
| `MongoEdgeBusyError` (`retryAfterMs`) | The server was full and refused; **nothing ran** | Retry after `retryAfterMs`, or fail fast to the user |
| `MongoEdgeAmbiguousWriteError` (`ambiguous: true`) | A write timed out or the connection failed **after sending**; it **may have run** | Check before retrying, or make the write idempotent |
| `MongoEdgeTimeoutError` | A read got no answer in `timeoutMs` | Safe to retry a read |
| `MongoEdgeError` with `code` / `errorLabels` | MongoDB rejected the operation (for example `11000` duplicate key) | Same as with the driver |
| `MongoEdgeAuthError` / `MongoEdgeForbidden` | Bad token / database not allowed | Configuration |

`edge.stats()` returns `{ calls, ok, busy, errors, ambiguous }`.
