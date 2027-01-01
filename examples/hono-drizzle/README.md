# Hono + Drizzle

A small invoices API where no handler mentions the tenant.

```bash
npm install
npm start
```

```bash
# Acme sees only its own invoice
curl -H 'Authorization: Bearer token-acme' http://localhost:3000/invoices

# Another tenant's invoice: 404
curl -H 'Authorization: Bearer token-acme' http://localhost:3000/invoices/inv_g

# Writing into another tenant: 403
curl -X POST -H 'Authorization: Bearer token-acme' -H 'Content-Type: application/json' \
  -d '{"id":"x","tenantId":"globex","title":"spoof"}' http://localhost:3000/invoices
```

CI runs this example against the packed tarball (`npm run example:smoke`).
