---
title: "How to Add a Custom Domain to a Cloudflare Worker, Step by Step"
description: "Add your domain to Cloudflare, switch nameservers, then attach your Worker with a Custom Domain in wrangler.jsonc. Cloudflare adds DNS and the SSL certificate."
slug: cloudflare-custom-domain-for-workers
audience: beginner
keywords:
  - cloudflare custom domain worker
  - cloudflare workers custom domain
  - workers custom domain vs route
  - cloudflare change nameservers
  - api subdomain cloudflare worker
  - wrangler custom_domain
  - cloudflare worker ssl
updated: 2026-12-07
readingMinutes: 8
faq:
  - question: "How do I use my own domain with a Cloudflare Worker?"
    answer: "Add the domain to Cloudflare and point its nameservers to Cloudflare. Then add a route with custom_domain set to true in wrangler.jsonc, or add a Custom Domain in the dashboard. Cloudflare creates the DNS record and the certificate."
  - question: "What is the difference between a Custom Domain and a Route?"
    answer: "A Custom Domain makes the Worker the origin for a whole hostname, and Cloudflare manages its DNS record and certificate. A Route runs the Worker for a URL pattern in front of an existing proxied hostname, usually one with its own origin server."
  - question: "How long does it take to change nameservers to Cloudflare?"
    answer: "Your registrar can take up to 24 hours to update the nameservers. Cloudflare emails you and marks the domain Active when it is done."
  - question: "Do I need to buy an SSL certificate for a Worker on a custom domain?"
    answer: "No. Cloudflare issues free Universal SSL certificates for active domains, and a Custom Domain also gets its own certificate, including for deeper subdomains like a.b.example.com."
---

# How to add a custom domain to a Cloudflare Worker

To serve a Worker on your own domain, add the domain to Cloudflare as a zone, change your registrar's nameservers to Cloudflare's, and attach the Worker with a Custom Domain. Cloudflare then creates the DNS record and the SSL certificate for you.

This guide walks through each step with the Wrangler configuration, then explains when to use a Route instead.

## Words you will see

| Term | Meaning |
|---|---|
| Domain | A name you own, such as `example.com`. |
| Zone | A domain added to Cloudflare. Cloudflare manages its DNS records. |
| Nameservers | The servers that answer "where does this domain live?" Your registrar points the domain at them. |
| Registrar | The company where you bought the domain. |
| Subdomain | A name under your domain, such as `api.example.com`. |
| Custom Domain | A Cloudflare feature that makes a Worker the origin for one hostname. |
| Route | A URL pattern, such as `example.com/api/*`, that runs a Worker in front of a hostname. |

## Before you start

You need:

- A Cloudflare account.
- A registered domain. If you buy one from [Cloudflare Registrar](https://developers.cloudflare.com/registrar/), it already uses Cloudflare DNS, and you can skip to step 4.
- A Worker that you can deploy with Wrangler.

## Step 1: Add your domain to Cloudflare

1. In the Cloudflare dashboard, go to **Domains** and select **Onboard a domain**.
2. Enter your apex domain, for example `example.com`. The apex is the domain without any subdomain.
3. Choose how to import your existing DNS records, and select **Continue**.
4. Select a plan. The Free plan is enough for a Worker on a custom domain.

Cloudflare's [onboarding guide](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/) covers each screen.

## Step 2: Review your DNS records

Cloudflare scans for your existing records, but the scan can miss some. Before you switch, compare the list with your current DNS provider. Pay special attention to:

- Records for the apex and `www`.
- Email records, such as `MX` and the `TXT` records for SPF, DKIM, and DMARC. A missing `MX` record breaks your email.

Add any missing records, then select **Continue**.

## Step 3: Change your nameservers

Cloudflare gives your zone two nameservers. To make Cloudflare answer for your domain:

1. Copy the two nameservers from the onboarding screen, or later from the zone's **Overview** page.
2. Log in to your registrar.
3. If DNSSEC is on, turn it off at the registrar first. Changing nameservers while DNSSEC is active can make your domain unreachable. You can turn it on again through Cloudflare later.
4. Replace the registrar's nameservers with Cloudflare's two nameservers, and save.
5. Wait. The registrar can take [up to 24 hours](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/).

When the change is done, Cloudflare emails you and the domain shows as **Active**. To check from your terminal:

```sh
dig ns example.com @1.1.1.1
```

The answer should list the two Cloudflare nameservers.

## Step 4: Attach your Worker with a Custom Domain

A [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) makes your Worker the origin for a hostname. You do not create DNS records or certificates yourself.

1. Add a route with `custom_domain` set to `true` in your Wrangler configuration:

   ```jsonc
   // wrangler.jsonc
   {
     "name": "my-api",
     "main": "src/index.js",
     "compatibility_date": "2025-11-01",
     "routes": [
       { "pattern": "api.example.com", "custom_domain": true }
     ]
   }
   ```

2. Deploy:

   ```sh
   npx wrangler deploy
   ```

Wrangler creates the Custom Domain. Cloudflare adds a DNS record that points to the Worker, and issues a certificate for the hostname.

To use the dashboard instead, open **Workers & Pages**, select your Worker, then go to **Settings** > **Domains & Routes** > **Add** > **Custom Domain**.

### Several hostnames

You can attach more than one hostname to the same Worker:

```jsonc
{
  "routes": [
    { "pattern": "example.com", "custom_domain": true },
    { "pattern": "api.example.com", "custom_domain": true }
  ]
}
```

### Rules for Custom Domains

- The pattern is a hostname only. Every path on that hostname runs the Worker, for example both `api.example.com/login` and `api.example.com/users`.
- Custom Domains do not support wildcards such as `*.example.com`.
- You cannot create a Custom Domain on a hostname that already has a `CNAME` record, or on a zone you do not own. Delete the old record first.

## Custom Domain or Route?

A [Route](https://developers.cloudflare.com/workers/configuration/routing/routes/) runs your Worker for a URL pattern on a hostname that already exists in your zone. Calling `fetch(request)` in the Worker passes the request on to your origin server.

| | Custom Domain | Route |
|---|---|---|
| The Worker is | The origin | A layer in front of an origin |
| DNS record | Created for you | You create a proxied record first |
| Certificate | Created for you | Covered by your zone's certificate |
| Pattern | A hostname, such as `api.example.com` | A URL pattern, such as `example.com/api/*` |
| Use it when | The Worker is your whole app or API | You add logic in front of an existing server |

A Route in Wrangler needs the zone:

```jsonc
{
  "routes": [
    { "pattern": "example.com/api/*", "zone_name": "example.com" }
  ]
}
```

Before you add a Route, make sure the hostname has a DNS record with the proxy turned on (the orange cloud), or requests never reach Cloudflare.

## How does SSL work?

You do not buy or install a certificate.

- [Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/) gives every active zone a free certificate for the apex (`example.com`) and first-level subdomains (`api.example.com`). It is issued after the domain is active.
- A Custom Domain also gets its own certificate for its hostname. That covers deeper names such as `v1.api.example.com`, which Universal SSL does not. Deleting the Custom Domain does not delete this certificate; remove it under **SSL/TLS** > **Edge Certificates** if you no longer need it.

## How do you verify it works?

1. Check DNS:

   ```sh
   dig api.example.com @1.1.1.1
   ```

   You should get Cloudflare addresses.

2. Check the response and the certificate:

   ```sh
   curl -sI https://api.example.com
   ```

   An HTTP status from your Worker, with no certificate error, means DNS, SSL, and routing all work.

3. In the dashboard, the Worker's **Settings** > **Domains & Routes** lists the Custom Domain.

### Turn off the workers.dev address

Your Worker also answers on `<name>.<subdomain>.workers.dev`. To serve it only on your domain, set `workers_dev` to `false`:

```jsonc
{ "workers_dev": false }
```

Set it in the file. If you only turn it off in the dashboard, the next `wrangler deploy` turns it on again.

## Example: an API for MEP on a subdomain

If you run MEP, a common setup is the site on the apex and the MongoDB-backed API on `api.example.com`:

```jsonc
{
  "name": "my-api",
  "main": "src/index.js",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "routes": [{ "pattern": "api.example.com", "custom_domain": true }],
  "workers_dev": false,
  "durable_objects": { "bindings": [{ "name": "POOL", "class_name": "PoolObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PoolObject"] }],
  "vars": { "POOL_LOCATION": "weur" }
}
```

The domain changes where users reach the Worker. It does not change where the pool objects run. They still follow `POOL_LOCATION`, near your database.

## Next steps

- Connect a database with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Make the Worker faster with [these tips](/guides/speed-up-cloudflare-workers).
- Read Cloudflare's [routing overview](https://developers.cloudflare.com/workers/configuration/routing/).
