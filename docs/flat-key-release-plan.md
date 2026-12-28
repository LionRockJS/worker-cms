# Flat keys: release plan

A blueprint field named `link__label` was stored as `"link": { "label": … }`. It is now one
key, `"link__label": …`, as in [LECT](https://lectjs.com/index.html). The rules are in the
core protocol, [5.1 and 5.3](cms-core-protocol.md#51-rules-for-stored-content).

Every reader accepts both forms. Pages change when they are saved, and a sweep changes the
rest.

## Order

1. **Sites first.** Deploy the sites that read the published database and use grouped
   fields. They have to read both forms before a CMS writes the new one:
   - the Colorholic site and its theme editor;
   - `worker-web`, which reads the published database of this CMS.
2. **The CMS.** For a safe way back, deploy the version that reads both forms and still
   writes the old one, then the version that writes the new one.
3. **Dry run.** Scheduled maintenance counts the old pages by itself and logs one line:
   `flat keys: 12 page(s) and 9 published copies would change`. No line means there are none.
4. **Convert.** Back up both databases, then set `FLAT_KEY_SWEEP = "true"`. It changes 10
   pages each time, with their published copies, and logs `flat keys: done`. Remove the
   setting afterwards.

*Check:* the same page before and after, on the site and in the editor. It must not show as
changed since it was published.

*Roll back:* go back to the version that reads both forms, not to an older one. An older CMS
does not find the new keys, and saving a page there adds empty old ones.

## What the sweep leaves alone

- Older versions and trash. They are converted when they are opened or restored to a draft
  and saved.
- Published rows without a draft, and copies in R2 or in a plugin target. Publish the page
  again to change those copies.
- Page types that nothing declares, such as those of a plugin that is down. The sweep starts
  again when the type is back.
- Objects that no blueprint declares with a double underscore. They belong to the plugin or
  import that wrote them.

## Other copies of the CMS

`frameworks/zeroxcms/cms`, `workers/0xCMS/worker` and `colorholicstyling/cms` have their own
older code and still write the old form. They keep working, because nothing here changes
their databases.
