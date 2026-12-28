# Separate owner sign-in from runner ownership

Cloudflare Access handles passkey enrollment and sign-in so the assistant does not manage credentials for each device. The runner verifies the signed application assertion, intended audience, validity period and owner identity on every browser request because a forwarded email header alone proves nothing. It checks the public host and requires the exact origin for mutations.

Private test clients use a separate bearer mode. The runner selects one mode at startup so a private token cannot bypass browser sign-in. Only the runner receives the storage credentials, and signing in on another device does not transfer [runner ownership](../../GLOSSARY.md).

Access enforces the login method and revokes sessions. The runner cannot detect revocation of a copied, unexpired assertion on its own, so the [browser origin must remain private](../cloudflare.md#owner-browser-access).
