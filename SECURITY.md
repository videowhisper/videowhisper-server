# Security and responsible reporting

This distribution provides a local evaluation stack. It is not a turnkey
multi-tenant production hosting environment. See the [README](README.md) for
TLS, private callback/API listeners, account policy, and grant lifetime.

- Use a unique signing key, separate accounts and media grants, and HTTPS/RTMPS
  for external connections. Never expose the internal control APIs or callbacks.
- Keep media, configuration, tokens, credentials and grant state private and
  outside the source checkout. Do not copy real customer material into tests.
- An issued media credential has a bounded lifetime. Revocation of future
  admissions is distinct from closing an already admitted media session.
  Monitor resource use, set quotas, and patch the underlying engines and OS.
- CRM provisioning is optional: it sends the supplied account credential and
  the calling product identifier to the operator-configured HTTPS settings
  endpoint. Local account mode does not contact CRM. Only enable guest media
  access when the show is intended to be public.

Report security concerns privately using [VideoWhisper support](https://consult.videowhisper.com/).
Include the affected release and a sanitized description; omit live credentials,
private media, account records and other customers' data. Do not post secrets
or active vulnerability details in public issues. Test only your own systems
or isolated fixtures with permission.
