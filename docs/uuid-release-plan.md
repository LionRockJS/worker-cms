# Release plan: ids inside, uuids outside

**Accepted for 0xCMS · 28 December 2026 · steps 1 to 6 are written and tested, but not deployed. One part of step 6 is left**

The protocols now say that an `id` is used only inside one database, and that everything
outside names pages and tags by `uuid`: [core 4.4](cms-core-protocol.md#44-id-and-uuid),
[publish 8](cms-publish-protocol.md#8-published-database),
[plugin 9.12](plugin-protocol.md#912-ids-and-uuids). A submission is recognized by its page
type and no longer by a negative `id`: [publish 11](cms-publish-protocol.md#11-submissions).
This plan brings the code there.

It covers the CMS, `cms-plugin-events` and `worker-rsvp`. Four more plugins read the same
pages and must be changed too: `cms-plugin-checkin`, `cms-plugin-ticket`,
`cms-plugin-event-action` and `cms-plugin-eventbrite`.

## The idea

The projects do not have to change at the same moment. Three rules make it safe:

1. **Read first, write later.** Every program learns to read uuids before any program
   writes them. Until step 4 the stored data and the links stay as they are.
2. **Old ids stay readable.** Links in sent emails and printed QR codes keep working,
   because rows that are already published keep their `id`.
3. **Roll back one release only.** The release before must be able to read what the new one
   wrote. This is why the events plugin and `worker-rsvp` have two releases each.

| Step | Release | What changes for users | Needs |
| --- | --- | --- | --- |
| 1 | `worker-rsvp` reads both forms | Nothing | – |
| 2 | CMS A: new column, submission types, plugin API takes uuids | Nothing | – |
| 3 | Plugins read both forms | Nothing | 2 |
| 4 | Events plugin, then `worker-rsvp`, write uuids | New links hold uuids | 1, 2, 3 |
| 5 | CMS B: published database gives its own ids | Two CMSs can share a database | 4 |
| 6 | Old drafts converted, protocol examples updated | Nothing | 5 |

Steps 1 and 2 can be built at the same time. Step 5 is the only one that is hard to undo.

## What the code does today

These places decide the order.

| Place | Today | Problem |
| --- | --- | --- |
| [d1.ts](../src/features/publish/d1.ts), `pageStatement` | Copies the draft `id` and `page_id` into the published row | With two CMSs, a page can attach to the wrong parent, without an error |
| `d1.ts`, `catalogueStatements` | Deletes any tag with the same `id` or `slug` and another `uuid` | Removes the tag of another CMS |
| [submission-ingest.ts](../src/features/publish/submission-ingest.ts) | Finds submissions by `id < 0`, and their parent by draft `id` | Works only while both databases have the same ids |
| [dashboard.ts](../src/features/publish/dashboard.ts), [pull.ts](../src/features/publish/pull.ts) | Look up published tags, links and parents by draft `id` | Same |
| `worker-rsvp` `unsubscribe.ts` | Sends the published `id` to the CMS to update the draft | Would update **another page** once the ids differ |
| `worker-rsvp` `rsvp.ts`, check-in QR | Signs published ids, which the check-in plugin looks up among the drafts | Would find another guest, or none |
| `worker-rsvp` `submissions.ts` | Writes `edm_id` as the published `id` | The events plugin compares it with draft ids |
| Events plugin, guest field `refill` | Holds the draft `id` of an eDM, and `worker-rsvp` compares it with the published one | A reopened form would stay closed |

The last four are ids that leave one database and are used in the other. They must all be
gone before step 5.

## Step 1 · `worker-rsvp` reads both forms

- **Links** (`rsvp.ts`, `unsubscribe.ts`, `ticket.ts`): each part of the path, and `?edm=`,
  may be digits or a uuid. The signature covers the text exactly as it is in the link, so
  the key and the format of the signed text do not change.
- **Lookup** (`published.ts`): add a read by `uuid`. After that, use the row that was found
  and not the value from the link.
- **Comparisons** (`validContext`, `resolveEdm`, `edmBelongsToEvent` in `rsvp.ts` and
  `home.ts`): a pointer matches when it is the `id` **or** the `uuid` of the page.
- **Reopened forms** (`refillScope`, `allowRefill`): match a `refill` row by either form of
  the eDM.

*Check:* tests with an old link, a uuid link, a link that mixes both, a changed signature,
and lists whose pointers hold ids or uuids. Then open an old link on the live site.
*Roll back:* any time before step 4.

## Step 2 · CMS A

Nothing changes in what is published, except one extra column.

**Migrations** `0025` and `published/0005`, and `0026` for a site with the trash:

- `pages`, `trash_pages` and `tags`: `parent_uuid`.
- An index on `parent_uuid` in both databases, and one on `(page_type, parent_uuid)` in the
  published one.
- Fill it from the existing rows.
- **Trap:** the trigger `pages_updated_at` would give every page a new `updated_at`. The
  migration must drop it, fill the column, and create it again.
- Start the list of submission types with the page types of all drafts that have a version
  `ingest-submission`. Each site then keeps the types that it uses today, without any work.
  A type that also has pages made in the CMS is left out, because its pages could no longer
  be published. Its submissions are still found by their negative `id`.

**Submission types:**

- The list is stored in the settings, where an administrator can see and change it. The
  types that a plugin declares in `submissionTypes` are added to it, and they stay when the
  plugin goes away.
- The CMS refuses to publish a page of these types, and refuses a type that already has
  published pages.
- The admin shows the types of published rows that have no draft and are not on the list.

**CMS code:**

- Triggers in the draft database keep `parent_uuid` in step with `page_id` and
  `parent_tag`, so no write can forget it. They also link a page to a parent that arrives
  later. The published database has no triggers, and the publisher writes the column.
- The import takes a row when its type is on the list **or** its `id` is negative. It must
  also find older rows of a type that is added later. It finds the parent by
  `parent_uuid`. When a site left that out, the CMS first fills it from `page_id` inside the
  published database. Old sites therefore need no change.
- Published rows and the snapshots for R2 and plugins get `parent_uuid` and `tag_uuid`.
- An editor page with a uuid in a pointer field opens, shows and saves correctly.

**Plugin API**, plugin protocol 9.12:

- A uuid is accepted wherever an id is. A value with only digits is always an id, also as a
  string, since plugins send ids that way today.
- Answers give the uuid next to every id.
- `pointer_value`, `pointer_values`, the bulk copy and delete, and the `per_pointer` quotas
  find both forms. A quota that counts only one form would let a list grow past its limit.
- Create accepts `uuid`. The manifest accepts `uuids: true`.
- `GET /protocol` lists `uuids` only when all of this works.

**Before the deploy:** a site with `PUBLISH_APPROVALS_REQUIRED=true` publishes only fields
that an administrator has approved. The new ones are not on its list, so publishing stops
until they are added: `parent_uuid` for pages and taxonomies, and `tag_uuid` for the tags of
a page. Approve them right after the deploy. No configuration file in our folders turns this
setting on, but it can also be set in the Cloudflare dashboard.

*Check:* full tests, type check and schema check. Run the migration on a copy of the
eventuai database and compare the row counts and `updated_at` before and after. Look at the
list of submission types, which must hold `rsvp_response` and `rsvp_registration`. Then send
an RSVP answer on staging and see it arrive under the right guest.
*Roll back:* deploy the old CMS. The extra column does no harm. The new CMS fills any gaps
after it is deployed again.

## Step 3 · Plugins read both forms

- **Check-in, ticket, event-action, Eventbrite:** accept ids and uuids in links, pointers and
  filters. Look up the page first, then compare by page.
- **Check-in** also reads the new printed code (decision 1), next to the old one:

  ```text
  EAU{guest uuid without hyphens}:{M, or the number of the plus guest}:{check value}
  ```

  The check value is the first 16 hexadecimal digits of the HMAC-SHA256 of
  `checkin:{guest uuid}:{M or number}`, made with the signing key of the events plugin. The
  uuid is signed in lower case. Step 4 prints the whole code in upper case, which gives a
  smaller QR code. The reader accepts both.
- The five plugins share one file, `src/page-ref.ts`. Each has the same copy.
- **Events, first release:** the same, and also in these ordinary fields: `edm_id`,
  `sent_edm[].edm`, `refill[].edm`, the keys of `latest_response`, `primary_guest`,
  `companion_links[].guest_id`, `applied_guest_id`, `converted_guest_id`, `contact_id` and
  `event_id`.
- **Trap:** `rsvp.ts` tests the keys of `latest_response` with `/^\d+$/`. A uuid would be
  taken for "no eDM", and the form would be reopened for the wrong one.
- The events plugin declares `rsvp_response` and `rsvp_registration` in `submissionTypes`, and
  the form plugin declares `form_submission`.
- **SDK:** `get`, `update` and `remove` in `cms-plugin` accept a uuid.

*Check:* run each plugin's tests with pages in the old form, the new form, and a mix. Scan
an old printed code.
*Roll back:* any time before step 4.

## Step 4 · Write uuids

Deploy in this order, and wait until each works.

**An upgrade of a CMS now turns on uuids.** Once 4a and 4b are live, the plugins start to
write uuids for a CMS within five minutes after it gets CMS A. So for every CMS that is
upgraded later, first deploy its `worker-rsvp` (step 1) and its check-in plugin (step 3).

**4a. Events, second release**

- New pointers, the fields listed in step 3, and new links for RSVP, unsubscribe and
  check-in hold uuids.
- One events Worker can serve several CMSs. It must therefore ask each CMS for `/protocol`
  and write uuids only where `uuids` is listed. Keep the answer for a few minutes, because
  each call counts against the request limit.
- Old rows are changed when they are next saved. There is no large conversion job here.
- Printed QR codes use the new signed code (decision 1). The check-in kiosk, which makes the
  same codes for badges, changes with it. Scan a printed one with the real scanner first.
- **Before the deploy,** check that the check-in plugin has the signing key of the events
  plugin (`EVENTS_PLUGIN_SECRET`) for this CMS. The old printed codes work without it. The
  new ones cannot be read without it.
- Do not deploy or upgrade while an eDM is being sent to a list. The links change, and the
  batch would stop because it no longer matches its plan.
- These stay ids, because only the same CMS or its plugins read them: `page_id`, links inside
  the admin, `_guest` in the event history of a contact, and the tokens for links that the
  author of an eDM types by hand (`view_id`, `sign`).
- An answer in `latest_response` keeps the key it has. The CMS merges objects, so a new key
  would leave the old answer beside the new one.

**4b. Ticket, event-action, Eventbrite:** write uuids under the same condition.

**4c. `worker-rsvp`, second release**

- **Before the deploy,** check that both RSVP types are on the list of that CMS. The new
  rows have a positive `id`, so the CMS would not import a type that is missing.
- Submissions: leave out `id`, and write `page_id` and `parent_uuid`, and `edm_id`,
  `event_id` and `list_id` as uuids.
- The unsubscribe call names the guest by `uuid`.
- The check-in QR code holds uuids. It is a link, so it grows to 57 squares per side. The
  address in `CHECKIN_BASE_URL` can have at most 66 characters, or the code does not fit.

*Check:* on staging, one event from start to end: create, publish, send an eDM, open the
link, answer, import, reopen the form, answer again, unsubscribe, scan at the door. Repeat
with an event that was made before step 4.
*Roll back:* to the release of step 3 (plugins) or step 1 (`worker-rsvp`), and not further.

## Step 5 · CMS B

On staging first. A live site gets it only when a second CMS needs its database (decision 3).

This is a release of its own, apart from CMS A, so commit the two separately. There is no
migration.

**Before the deploy:**

- Check that no site or plugin of that CMS still carries an id from one database to the
  other (see "Which sites").
- Look for published tags that the CMS no longer has. Until now it replaced such a tag when a
  new one had its slug. From now on the new tag is refused, and the old row has to be removed
  from the published database by hand.
- Let the import run until nothing is left. A waiting submission of an older site names its
  guest only by `id`, and the import can no longer look that up among the drafts.
- A page that was published while its parent was not, and before CMS A, does not name its
  parent by `uuid`. Publish it again after the deploy.

- **Pages:** find the row by `uuid` and keep its `id`. A new row gets a new `id`. Set
  `page_id` from `parent_uuid`, also on rows that were waiting for this parent, and clear it
  when the parent is withdrawn.
- **New ids:** use the rule in [snapshot-id.ts](../src/core/db/snapshot-id.ts) and not the
  default of the column. The default can give the same number twice in a batch of 100 pages.
  The `id` of a removed guest must not be given to another guest, or an old link would
  open the wrong person's form.
- **Pointers:** the published copy always holds uuids. An id that matches no page stays.
  The publish protocol asks for an empty string there (4), so this is still open.
- **Status:** compare drafts and published copies after changing both to uuids. Otherwise
  every published page shows "modified" until it is published again.
- **Tags:** upsert and remove by `uuid`. A slug that belongs to another tag stops the publish
  and names both tags. Nothing is deleted any more.
- **Waiting retries:** tag operations that were stored before the deploy hold ids, so the
  retry must accept both forms.
- `creator` and `editors` are null in published rows.
- The dashboard and pull look up tags, links and parents by `uuid`.

*Check:* repeat the test of step 4 with an event whose draft and published ids differ. Add
tests for two CMSs in one database: the same `id` for two pages, the same tag slug, a child
that arrives before its parent, and a parent that is withdrawn and published again.
*Roll back:* **take a copy of the published database first.** The old CMS writes draft ids
again, and these can belong to other pages by then. To go back after new pages were
published, restore the copy, import the submissions that came in since, and publish again.

## Step 6 · Clean up

- **Old drafts.** The timer of the CMS converts the ids in stored draft pointers
  ([pointer-sweep.ts](../src/features/plugins/pointer-sweep.ts)): 10 pages each time, which
  is about 2,900 a day with a timer of 5 minutes. A page type waits until every plugin that
  may use it has `uuids: true`. Only the pointers change, in the page and in its newest
  version, and `updated_at` stays. Each batch is in the audit log as `page.pointer-sweep`.
  When it is done, it looks again once a day, because the editor still writes ids.
- **Plugins.** Events, check-in, ticket, event-action, Eventbrite and import-export now have
  `uuids: true`. Import-export may use every type, so without it nothing would be converted.
- **Contacts** does not have it, because it does not read uuids yet. So `contact`,
  `organization` and `email_quality` keep their ids. This does no harm.
- **Examples.** The two examples in publish protocol Appendix A are now part of the protocol,
  in both languages, with their tests. A page file no longer has `tag_id`.
- **Left to do:** remove the `id < 0` check from the import, on each CMS once every type that
  a site writes is on its list. Rows that already have a negative `id` keep it, and are
  found by their type.
- **Keep** the reading of old links and of ids in old versions.

This starts by itself once this CMS and the plugins are deployed. The log line
`draft pointers: … wait for uuids: true from …` names the plugins that hold it up.

*Check:* on staging, look at a guest list, a check-in and a new RSVP answer before and after
the guests are converted.
*Roll back:* the ids do not come back. After this, do not go back to a CMS from before step 2
or to plugins from before step 3, since they do not find uuids in pointers. To stop it before
it starts, leave `uuids: true` out of one plugin that uses the type.

## Which sites

Each CMS is upgraded on its own. Suggested order for steps 1 to 4: staging,
then the self-hosted staging, then cms.eventuai.com, then the others.

- Apply the migrations of **both** databases before each CMS deploy.
- A push to the `eventuai` branch of the events plugin deploys it live. Push step 4a only
  after the CMS and the check-in plugin are ready.
- Three more programs write or read a published database. They were only searched, not
  studied: `worker-form` and two sites that are not named here. All three write negative
  ids, one writes several types, and one stores the published `id` of a form in `form_id`.
  Check them before **their** CMS gets step 5, and before its `id < 0` check is removed.
  Steps 1 to 4 do not affect them.
- The other plugins that use page ids (contacts, forms, procurement and so on) should keep
  working with ids, because they talk only to their own CMS. They were only searched, too.

## Not in this plan

- Publishing into **several** databases. Today the CMS has one, `PUBLISHED_DB`. Step 5 makes
  the data safe for it, but choosing and managing several targets is a project of its own.
- What CMS A does with a submission whose personal fields CMS B has encrypted. The protocol
  does not answer this yet, and it must before two CMSs exchange real guests.

## Decisions

Accepted on 28 December 2026.

1. **Printed check-in codes are replaced.** The short code (`EAI…`) holds the ids of the list
   and guest, and its check value uses no secret, so a person who knows two ids can make a
   valid-looking code for that guest. The new code holds the guest `uuid` and a signed value.
   In a test the QR code grew from 29 to 33 squares per side. The old codes must still be
   read until those events are over, so the weakness ends only then.
2. **Old links of withdrawn guests may stop working.** After step 5, a page that is withdrawn
   and published again gets a new `id`. Its links from before step 4 then stop working. Those
   guests get a new link.
3. **Step 5 waits on live sites.** It is needed only when a second CMS shares a database.
   Steps 1 to 4 come first, then step 5 on staging. A live site gets it when it needs it.
