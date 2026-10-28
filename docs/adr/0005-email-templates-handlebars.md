# 0005 — Email templates: Handlebars stored in Postgres

**Context.** The plan recommended React Email (D19). The spec also requires that templates can be edited in admin, previewed and localized without a deploy (§5.13), which React components can't offer.

**Decision.** Templates are `NotificationTemplate` rows, one per key, channel and locale, holding Handlebars source for the subject, HTML body and text body. The worker renders and sends them. HTML output is escaped by default, so values a customer typed can't inject markup. Locale falls back from `bn-BD` to `bn` to `en`. Available helpers: `money` and `date`.

Content Editors (`notifications.copy.write`) can change wording. Only `notifications.templates.write` can create templates or turn them on and off.

**Consequences.** Branded layouts are written as HTML inside the template. React Email can still be used to author that HTML offline.
