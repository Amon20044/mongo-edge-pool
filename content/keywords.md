---
title: "MEP keyword and intent map"
description: "Search and AI-assistant queries for three personas, grouped by intent and mapped to the MEP page that should answer each one."
updated: 2026-12-08
---

# MEP keyword and intent map

This map lists what people type into Google and ask ChatGPT, Perplexity, Claude, or Gemini, grouped by persona and intent, and the page on the MEP site that should answer it. Use it to pick titles, H2s, FAQ questions, internal link anchors, and `keywords` frontmatter.

Page paths:

| Short name | Path |
|---|---|
| Home | `/` |
| Pooling | `/guides/what-is-connection-pooling` |
| Load balancing | `/guides/what-is-load-balancing` |
| Flagship | `/guides/mongodb-on-cloudflare-workers` |
| Too many connections | `/guides/mongodb-too-many-connections-serverless` |
| Durable Objects | `/guides/durable-objects-for-database-connections` |
| Speed up | `/guides/speed-up-cloudflare-workers` |
| Custom domain | `/guides/cloudflare-custom-domain-for-workers` |
| LazyLayers | `/guides/cache-mongodb-reads-with-lazylayers` |
| Comparison | `/guides/mep-vs-hyperdrive-and-alternatives` |
| Mongoose | `/guides/mongoose-on-cloudflare-workers` |
| Poolers | `/guides/database-connection-poolers-compared` |
| FAQ | `/faq` |
| Docs | `/docs/architecture`, `/docs/sizing-and-cost`, `/docs/operations`, `/docs/frameworks`, `/docs/benchmarks` |

## Persona 1: the learner

Someone new to backend work. They do not know what pooling or load balancing is, and they search for definitions, analogies, and "explain like I'm five" answers. They often ask an AI assistant first.

| Intent | Google queries | AI assistant prompts | Page |
|---|---|---|---|
| Understand pooling | what is connection pooling; connection pooling explained; database connection pool; why use a connection pool; connection pool vs single connection | "Explain connection pooling simply with an analogy" / "Why do databases need connection pools?" | Pooling |
| Understand driver settings | mongodb maxpoolsize; mongodb minpoolsize; what is maxconnecting mongodb | "What does maxPoolSize do in the MongoDB Node driver?" | Pooling |
| Understand load balancing | what is load balancing; load balancing algorithms; round robin load balancing; least connections load balancing; power of two choices load balancing | "What is load balancing, explained for beginners?" / "Round robin vs least connections?" | Load balancing |
| Understand serverless limits | why can't serverless keep database connections; serverless database connection problem; what is serverless | "Why is connecting to a database from serverless functions slow?" | Pooling |
| Understand Durable Objects | what are durable objects; cloudflare durable objects explained; durable objects use cases | "What is a Cloudflare Durable Object in simple terms?" | Durable Objects |
| Put a project online | cloudflare custom domain worker; how to add domain to cloudflare; change nameservers to cloudflare; cloudflare worker subdomain; workers.dev custom domain | "How do I put my Cloudflare Worker on my own domain?" | Custom domain |
| Learn caching basics | what is caching; cache aside pattern; how to cache database queries | "What is the cache-aside pattern?" | LazyLayers (and layerscache.com/docs/learn) |

## Persona 2: the intermediate developer on Workers

Already ships Workers. Hit "too many connections", slow first requests, or the retired Atlas Data API. Searches for error messages and "how to" queries, and wants copy-paste code.

| Intent | Google queries | AI assistant prompts | Page |
|---|---|---|---|
| Connect MongoDB | mongodb cloudflare workers; connect mongodb from cloudflare worker; cloudflare workers mongodb example; mongodb driver cloudflare workers; mongodb atlas cloudflare workers | "How do I connect MongoDB to a Cloudflare Worker in 2026?" / "Show me a Worker that queries MongoDB Atlas" | Flagship |
| Replace the Data API | atlas data api deprecated; atlas data api alternative; mongodb data api end of life; mongodb https endpoints replacement | "The Atlas Data API is gone, what do I use from Workers?" | Flagship, FAQ |
| Check Hyperdrive | hyperdrive mongodb; does hyperdrive support mongodb; cloudflare hyperdrive mongo | "Can I use Hyperdrive with MongoDB?" | Flagship, Comparison |
| Fix connection floods | mongodb too many connections serverless; mongodb connection limit reached; atlas connection limit; mongodb connections spike; serverless database connection exhaustion; mongodb connection pool exhausted | "Why does my serverless app open thousands of MongoDB connections?" / "How do I limit MongoDB connections from Workers?" | Too many connections |
| Fix slow queries | mongodb slow cloudflare workers; cloudflare worker database latency; first request slow worker; mongodb cold start | "Why is MongoDB slow from my Worker?" | Flagship, Speed up |
| Make Workers faster | speed up cloudflare workers; cloudflare workers performance; cloudflare workers slow; smart placement cloudflare; cloudflare workers cache api; promise.all workers; server-timing header | "How can I make my Cloudflare Worker faster?" | Speed up |
| Cache reads | cache mongodb queries; mongodb cache cloudflare workers; cloudflare kv cache database; cache aside mongodb; getorset cache nodejs; lazy-layers-cache | "How do I cache MongoDB reads in a Worker with KV?" | LazyLayers |
| Use Mongoose | mongoose cloudflare workers; mongoose durable objects; mongoose workers nodejs_compat; cannot perform i/o on behalf of a different request; cannot perform i/o on behalf of a different durable object | "Does Mongoose work on Cloudflare Workers?" / "Why do I get 'Cannot perform I/O on behalf of a different request'?" | Mongoose |
| Use a framework | hono mongodb cloudflare; express cloudflare workers mongodb | "How do I use Hono with MongoDB on Workers?" | `/docs/frameworks`, Flagship |
| Size and configure MEP | mongo-edge-pool; mongo-edge-pool example; POOL_SIZE durable objects; mongodb durable object pool | "How do I configure mongo-edge-pool?" | Flagship, `/docs/sizing-and-cost` |
| Set up a domain for the API | cloudflare workers custom domain vs route; api subdomain cloudflare worker; wrangler custom_domain | "Custom Domain or Route for my Worker API?" | Custom domain |

## Persona 3: the professional evaluating options

A tech lead or senior engineer. Compares Hyperdrive alternatives, cost, limits, and failure modes before committing. Searches comparison and pricing queries, and asks assistants for trade-off tables.

| Intent | Google queries | AI assistant prompts | Page |
|---|---|---|---|
| Find alternatives | hyperdrive alternative; hyperdrive alternative mongodb; mongodb proxy cloudflare workers; cloudflare containers mongodb | "What are the options for MongoDB on Cloudflare Workers, with trade-offs?" | Comparison |
| Compare directly | mongo-edge-pool vs hyperdrive; durable objects vs hyperdrive; durable objects vs containers database | "Compare Hyperdrive, Durable Objects and a VM proxy for database access" | Comparison |
| Compare poolers | pgbouncer vs hyperdrive; pgbouncer for mongodb; connection pooler comparison; serverless connection pooling | "Is there a PgBouncer for MongoDB?" / "PgBouncer or Hyperdrive for Workers?" | Poolers |
| Understand the design | durable objects connection pool; durable objects database connection; durable objects single threaded; durable objects location hint | "Can a Durable Object hold a database connection, and what are the limits?" | Durable Objects, `/docs/architecture` |
| Estimate cost | durable objects pricing; durable objects duration billing; durable objects hibernation billing; cost of mongodb on cloudflare workers | "How much does a Durable Object cost per month if it never sleeps?" | `/docs/sizing-and-cost`, Durable Objects, FAQ |
| Check limits | durable objects limits; durable objects requests per second; atlas connection limits per tier; workers simultaneous connections limit | "What limits should I expect with Durable Objects and Atlas?" | Too many connections, Durable Objects, FAQ |
| Evaluate reliability | backpressure durable objects; retry writes safely; load shedding cloudflare workers; admission control nodejs | "How does mongo-edge-pool handle overload?" | `/docs/architecture`, Load balancing |
| Plan operations | durable objects deploy behavior; durable objects code update; warm durable objects before traffic spike; monitor durable objects | "What happens to Durable Objects during a deploy?" | `/docs/operations`, FAQ |
| Check performance | mongodb cloudflare workers latency benchmark; durable objects latency | "What latency should I expect from MongoDB via Durable Objects?" | `/docs/benchmarks`, Comparison |
| Assess the project | mongo-edge-pool license; is mongo-edge-pool production ready; mongo-edge-pool security | "Is mongo-edge-pool maintained and safe to use?" | FAQ, Home |

## Brand and navigational queries

| Query | Page |
|---|---|
| MEP mongo edge pool; mongo-edge-pool; mongo edge pool npm; mongo-edge-pool github | Home |
| mongo-edge-pool docs; mongo-edge-pool api | `/docs/architecture`, Home |
| lazylayers; lazy-layers-cache; layerscache | LazyLayers (and https://layerscache.com) |

## Answer-engine notes

AI assistants quote the first one or two sentences of a page and short FAQ answers. Each guide therefore:

- Opens with a direct answer to its title.
- Uses question-shaped H2s that match the prompts above.
- Has 2 to 4 FAQ entries in frontmatter for FAQPage structured data.
- Names facts plainly and links the source, for example "Hyperdrive supports PostgreSQL and MySQL only" linked to Cloudflare's docs.

Terms to use consistently: "MEP (`mongo-edge-pool`)", "pool of Durable Objects", "progressive overflow", "scale to zero", "warm connections", "refuses before any work runs".
