import { performance } from 'node:perf_hooks'
import { isAcError, MAX_ENVELOPE_BYTES } from '@usebag/core'
import {
  countDuration,
  countTelemetry,
  programName,
  RelayError,
  startTelemetry,
  stopTelemetry,
  telemetryDue,
} from '@usebag/edge'
import { EnterpriseError } from '@usebag/enterprise-client'
import { CliError, startRun, UsageError } from './args.ts'
import { causeWords, transportOf } from './causes.ts'
import { address } from './commands/address.ts'
import { audit } from './commands/audit.ts'
import { cardHook } from './commands/card-hook.ts'
import { connect } from './commands/connect.ts'
import { delegate } from './commands/delegate.ts'
import { grant } from './commands/grant.ts'
import { group } from './commands/group.ts'
import { held } from './commands/held.ts'
import { hostInstall } from './commands/host-install.ts'
import { identity } from './commands/identity.ts'
import { inbox } from './commands/inbox.ts'
import { init, restore } from './commands/init.ts'
import { keygen } from './commands/keygen.ts'
import { keys } from './commands/keys.ts'
import { localDelivery } from './commands/local.ts'
import { login } from './commands/login.ts'
import { logout } from './commands/logout.ts'
import { lookup } from './commands/lookup.ts'
import { mcp } from './commands/mcp.ts'
import { name } from './commands/name.ts'
import { onboard } from './commands/onboard.ts'
import { pair } from './commands/pair.ts'
import { pairings } from './commands/pairings.ts'
import { peer } from './commands/peer.ts'
import { record } from './commands/record.ts'
import { health, publish } from './commands/relay.ts'
import { resend } from './commands/resend.ts'
import { send } from './commands/send.ts'
import { signIn, signOut } from './commands/sign-in.ts'
import { status } from './commands/status.ts'
import { notice, telemetry, verbOf } from './commands/telemetry.ts'
import { unpair } from './commands/unpair.ts'
import { sessionCode, wakeHook } from './commands/wake-hook.ts'
import { watch } from './commands/watch.ts'
import type { Io } from './io.ts'
import { versionLine } from './packaged.ts'
import { PolicyFileError } from './policy.ts'
import { leaseFor } from './service.ts'

// The command line: one command per run, its exit status 0, or 1 with "bag: <code>: <detail>" on stderr (2 for
// an org policy file that cannot be read or does not verify; 3 for onboard's records written but not resolving yet).
// The enterprise commands (connect, sign-in, sign-out, status with no --as, mcp) exit 2 for usage, 3 for a session that
// has ended, 4 while a person of the organisation or its signer is still to act.
// No command prints key material: keygen, address and keys list print addresses, which are public by design.

export const USAGE = `bag: the bag v0 command line (pre-release)

usage: ${programName('bag', 'packages/cli/src/main.ts')} <command> [options]

  --allow-private-relays, on each command that takes it: bag checks a relay's address before it calls it and refuses
      one on a private, loopback or special-purpose address that is not one of your relays (a relay you give, or one
      your own address record lists). The flag turns that check off for every relay the run calls, the relays other
      people's records name included, and the run writes one line to stderr saying the check is off. Use it only on
      a closed network where every peer is trusted. A relay you give takes no query (?) and no fragment (#)
  --relay <url>... on send, resend, held, inbox, lookup, pair and peer may be given more than once (at most 64): each
      relay you give is one of yours for that run, matched by its whole address, path included, and kept nowhere.
      send, resend and held send through the first; the others are yours for the address check only

  keygen <name> [--custody file|keychain] [--keychain <file>] [--keychain-access prompt|security] [--new] [--local] [--dir <home>]
      a signing key and a separate sealing key; prints the address only. On a home that holds identities already, a
      new name needs --new (else exists). --local: on this machine only, relays [] and its first records kept
      here, nothing published (identity relays gives it relays later; not with --custody agent). --custody
      keychain keeps both in one item
      of a macOS keychain (the default keychain, or --keychain), which no application reads without a dialog
      (--keychain-access prompt, the default) or which /usr/bin/security reads while the keychain is unlocked
      (security, for a host no one watches); with no --custody, the keychain on macOS for a person at a terminal
      when a default keychain exists (prompt access; one stderr line says so), else a key file
  keygen <name> --custody agent --principal <identity> [--recovery personal|none] [--dir <home>]
      the agent identity <name>: a pointer of the public address and sealing key of the key file or keychain
      identity <identity>, no new key, and with --recovery its recovery setting; bag login <name> then holds it
  init <name> --relay <url>... [--custody file|keychain] [--accept-loss | --reprint] [--dir <home>]
      a person's identity with its recovery sheet, printed once on a terminal: the three seeds, the first relay and
      an 8-character checksum typed back; only then are the keys stored and the address record published (else
      single-copy, nothing written). --relay may be given more than once (at most 64): the record names every relay
      given, in order, and is offered to each; one that does not take it is a "failed address" line and exit 3,
      with the line that offers it again; it fails only when none takes it. --accept-loss: no sheet, the exact
      phrase instead. --reprint: the held sheet again, its checksum typed back clears a stale copy
  restore <name> [--relay <url>...] [--custody file|keychain] [--dir <home>]
      the identity back from its sheet, typed on a terminal with the echo off, its record looked up at each --relay
      given, then at the sheet's: refused on a bad checksum before any network call, on a record that revokes it,
      and stale on a record of other keys; asks before publishing when no relay holds a record; the record is
      offered to each of its relays, as init offers it
  address <name> [--dir <home>]
      prints the address of an identity
  keys list [--dir <home>]
      one line per identity, "<name> <address> <custody> <created>" (file, keychain or agent; an ISO 8601 UTC
      instant to the second, - when unknown), then "recovery=<setting>" for an agent pointer that has one, and
      "copy=<copy>" and "stale_since=<instant>" from a recovery state; never a key
  keys rotate <name> --relay <url>... [--accept-loss] [--dir <home>]
      publishes the identity's next epoch now (forward secrecy): a key record over a fresh sealing key, living a
      day, and the address record re-signed with no sealing key when it still names one, offered to every relay it
      lists: done once one holds each, "failed <kind> <address> <relay> <code>" for each that lags, which record keep
      carries; exit 3 when a record that carries a revoked list lags ("incomplete revocation ..."); login and record keep
      rotate on their own once the newest epoch is 12 hours old (record keep 11: run it at least every 11 hours).
      With no record at any relay the copy in the home goes on, rotation key and revoked list with it; an identity
      that published here and lost that copy is refused no-held-record unless --accept-loss says they are gone
  keys prune <name> [--dir <home>]
      replaces the identity's long-term sealing key by a fresh random seed that no record names, once epoch 1 is
      deleted; refused for an agent identity, an org, a group admin, an identity with no epoch, one that holds
      epoch 1 and one an bag login window holds
  login --as <name> --relay <url>... [--window <seconds>] [--dir <home>]
      opens a window, at most 8 hours (the default), in which the agent holds the principal <name>'s keys and
      answers sessions on <home>/agent.sock; runs on a terminal until logout, SIGINT, SIGHUP, SIGTERM or the
      window's end. Its address record is read at the relays named; logout re-signs it and publishes it. The
      groups the principal's identities hold are taken into the window (its sessions open at a group's mailbox)
  login --as <name> --device <file> [--window <seconds>] [--dir <home>]
      on a device: <name> holds the device key D; <file> is the hop P -> D of grant --device, from a principal in
      the name book. The window answers for P, ends by the hop's exp, signs only, opens nothing, reads no record
  grant --as <name> --session <address> --caveat <caveat>... --exp <unix seconds|+seconds> [--chain <file>] [--dir <home>]
      gives a session its first grant: the agent prints it on its terminal and signs only after one y there;
      --chain (on a device, the hop P -> D) is printed before it
  grant --as <name> --device <name|address> [--caveat <caveat>...] --exp <unix seconds|+seconds> [--dir <home>]
      the device hop P -> D, at most 30 days, for a key paired with bag peer, signed after one y at the agent;
      printed as a chain of one hop to carry to the device by hand
  logout --as <name> [--dir <home>]
      ends the window, drops every grant, and revokes the sessions' keys on the wire; on a device it signs nothing
      and prints "unrevoked <address> until <time>" per session, and the record address --revoke step for P
  pair --as <name> --relay <url>... [--rendezvous <url>] [--name <petname>] [--for <address>] [--ttl <seconds>] [--trust-domain <host>] [--allow-private-relays] [--dir <home>] [<code or invite>]
      the guided pairing one command: with a code or invite string it accepts (shows the six check digits to read
      out, then one y); with none it invites (prints a one-use code, waits, and takes the six digits the peer reads).
      For a host whose dialogs the model cannot answer; --name is asked at the terminal when it is left out. It runs
      the peer invite / peer accept ceremony below
  peer invite --as <name> --relay <url>... [--rendezvous <url>] --name <petname> [--for <address>] [--ttl <seconds>] [--allow-private-relays] [--dir <home>]
  peer accept --as <name> --relay <url>... [--rendezvous <url>] --name <petname> [--for <address>] <code or invite> [--allow-private-relays] [--dir <home>]
      pairs two identities on two terminals: invite prints a one-use pairing code (or string), live 600 s at
      most; accept shows six check digits, which its person reads to the inviter before answering y; invite never shows them and takes them typed (3 tries). Each side then names the other,
      trusts it in <home>/trust.json (0600; inbox and the MCP server read it) and adds it to its accept-from record
  pairings [--watch] [--org <domain>] [--dir <home>]
      the console's pairings for this machine's enterprise agent, once or every 15 s: peer invite's ceremony with
      the console's person typing the digits; a link the console revokes, or whose term ends, is unpaired
  unpair <address|domain:<host>> --as <name> [--relay <url>...] [--dir <home>]
      --relay is required but for an identity on this machine only, which takes none and tells no relay;
      the one way a root leaves: on a terminal, after one y, removes it from <home>/trust.json and from
      the newest accept-from of <name> (re-signed, max_bytes and ttl kept, published at each relay);
      refused accept-all under a held *, not-trusted when neither holds it. A root that onboard's cron
      line types in --accept comes back on its next run unless dropped there. For an own identity paired
      locally with <name>, it drops that local pair (run/local-peers.json) and calls no relay
  local-delivery on|off|hide <name>|show <name> [--dir <home>]
      the home word (<home>/run/local.json, on with no file) that lets this home's own identities message each
      other on this machine, never through a relay; off at once refuses them again (to-own-identity); hide <name>
      keeps one apart at once; on and show ask one y on a terminal
  identity relays <name> --relay <url>... [--dir <home>]
      on a terminal after one y: the relays of a bag service identity, its entry in <home>/identities.json
  identity keep-alive on|off|default <name> [--dir <home>]
      on a terminal: whether the bag service keeps the identity's records alive, in <home>/run/keep-alive.json; on
      and off hold until changed, default leaves it to the service's rule; prints "keep-alive <name> on|off|default"
  identity remove <name> [--relay <url>...] [--to <dir>] [--project <dir>] [--dir <home>]
      --relay is required but for an identity on this machine only, which takes none and tells no relay; takes
      one identity out of a home that may keep others, on a terminal after one y that names every change;
      nothing is deleted but local mail held for a pair of it, which is failed to its senders (by the bag service
      at its give-back when one runs) and dropped; its entry leaves <home>/identities.json. Its accept-from is re-signed to name only its own address at each relay (a relay that does
      not take it stops the run before anything local changes); trust.json loses the roots of that record no other
      identity's accept-from copy names; names.json forgets the names of its address, and an unpair line is printed
      for each other identity that accepts it; with --project, its bag server in .omp/mcp.json (and bag's wake link)
      or .mcp.json (and its wake hooks in .claude/settings.json) comes out, every other server and hook staying; a
      Codex table naming it is left for the person to edit. Its key file or keychain pointer, state/<name>/, its
      records, key-records and install/<name>.env move into --to (default <home>/../bag-left-<name>-<UTC stamp>,
      0700). Prints "removed <name> <address>: <dir>" last. Refused held while an MCP server or a keep job's plist
      holds it, window-open, exists for a --to that is not empty, stale-record on a change while asking, ENOENT
      when the identity is gone
  identity custody <name> --to keychain|file [--keychain <file>] [--keychain-access prompt|security] [--dir <home>]
      moves one key file or keychain identity into the other custody, on a terminal after one y: the new copy is
      written, read back and compared first; only then does the old key file (or keychain pointer) move into
      ~/.Trash/bag-custody-<name>-<UTC stamp>/, never deleted; a keychain item left behind is named with its
      delete line. Refused held while an MCP server holds it, not-authorized for an agent identity
  record address <name> --relay <url>... [--sealing-key] [--ttl <seconds>] [--rotated-from <name>] [--rotation-key <address>] [--revoke <address>...] [--out <file>] [--dir <home>]
      a signed address record (sealing key included with --sealing-key; ttl at most 86400, the default); with
      --rotated-from, a rotation from that identity's key, which countersigns it; --rotation-key names a separate
      key that may countersign this key's next rotation; --revoke names a key whose hops the record revokes (up
      to 1024): keep each entry until its hop's exp + TTL + skew (604800 + 300 s after the hop's exp with the
      relay defaults), the last second an envelope under that hop passes the stale-ts check; refused window-open
      while a login window of the home holds the identity (logout would overwrite the record)
  record accept-from <name> --root <address|domain:<host>|*>... --max-bytes <n> --ttl <seconds> [--out <file>] [--dir <home>]
      a signed accept-from record: the roots the mailbox accepts (a domain root accepts the domain's current key,
      which the relay resolves and pins), its largest envelope and its retention
  record keep --as <name> --relay <url>... [--every <seconds>] [--once] [--plist | --crontab] [--dir <home>]
  record keep --identities <file> (--once | --plist | --crontab)
      keeps the identity's records alive: at half the address record's ttl (or every <seconds>) signs its newest
      address record, and its accept-from record when it has one, again unchanged but for a newer iat, and offers
      both to every relay until each holds them, one line per republish, with the newest key record beside them;
      "incomplete revocation ..." when a record that carries a revoked list lags; runs until SIGINT or SIGTERM;
      --once republishes now.
      Beside a live MCP server that keeps its records alive it stands aside: held session-open <address>, exit 0.
      --identities runs --once for every identity of the file. --plist and --crontab print a job that runs --once four
      times a day, for a person to install; they write nothing
      While a login window of the home holds the identity it skips a cycle with "held window-open <address>" and
      tries again after 60 s (--once: refused window-open)
  publish <relay-url> <record-file> [--allow-private-relays] [--dir <home>]
      publishes a signed record; an address record of an identity a login window of the home holds is refused
      (window-open), as record address and record keep refuse it: logout would overwrite it. An address record that
      revokes goes to every relay it lists too; a listed relay on a private or loopback address that is not
      <relay-url> is refused (see --allow-private-relays above), and named with the others that did not take it
  delegate --from <name> --to <address> [--caveat <caveat>...] --exp <unix seconds|+seconds> [--chain <in.json>] --out <chain.json> [--dir <home>]
      one hop from the identity <name> to <address>, under the caveats it adds, appended to --chain when given;
      writes the chain and prints the subject, then "root <address> hops <n> exp <seconds> caveats <JSON list>"
  onboard <name> --domain <host> --relay <url>... --accept <address|domain:<host>|*>... [--handle <local>] [--org-key <name>] [--out <dir>] [--origin apex|bag] [--ttl <seconds>] [--chain-exp <seconds>] [--max-bytes <n>] [--retention <seconds>] [--check] [--allow-private-relays] [--dir <home>]
      puts the agent <name> on its org's own domain, and is run again (cron) as the daily refresh: the org key
      (--org-key, default org-<host>) and <name>'s key, each made when missing ("key <name> <address> new|existing");
      the tree to serve, <out> (default <home>/serve/<host>): the org's address record (its sealing key, the relays,
      --ttl default 86400, the rotation key and revoked list of the record already there kept) and the handle record
      of <local>@<host> (default <name>), verified, each put in place by a rename, 0644 ("wrote <file>"); <name>'s
      address and accept-from records (--max-bytes ${MAX_ENVELOPE_BYTES}, the envelope cap, and --retention 604800 by
      default; a held max_bytes is kept, but 65536, the old default, becomes the cap) in <home>/records, published at
      each relay ("published", or "unchanged" for a relay holding one of the same second); each
      --accept address trusted; the chain from the org key to <name>, <home>/<name>.chain.json (--chain-exp default
      604800). Then the owner's two steps: serve <out> as https://<host>/ (https://bag.<host>/ with --origin
      bag), and add the TXT record of the "dns" line; the next commands and a cron line; and the self-check,
      lookup of domain:<host> and the handle as a peer's edge resolves them ("check <line>"). --check runs only the
      self-check. Exits 0 when the handle resolves end to end, 3 when written and published but not resolving yet
  name add <name> <address> [--replace] [--dir <home>] | name list [--dir <home>] | name forget <name> [--dir <home>]
      the home's local name book, <home>/names.json (0600): a name ([a-z0-9][a-z0-9._-], at most 64) pinned to one
      address, changed only with --replace, which keeps the old one as former; list prints "<name> <address>" and a
      "  former <address> replaced <unix>" line per former address. Names are resolved here, never sent on the wire
  send --to <name|label|address> --body <json|@-|@file> [--type <type>] [--org <domain>]   with a live enterprise session: the rest its own
  send --as <name> --to <name|address|handle>... --relay <url>... --body <json|@-|@file> [--type <type>] [--auth <chain.json>] [--thread <id> [--prev <id>...]] [--policy <file>] [--members <file>] [--allow-private-relays] [--org <domain>] [--dir <home>]
      one envelope to every recipient, signed by <name>: as its own root, or with --auth as a session under the
      chain delegate wrote (whose last hop is to <name>); --to takes a name from the name book (else, with an
      enterprise session, an agent's label in the org's directory), an address, or a handle such as jane@acme.example,
      resolved through the domain's TXT record, its org record and the handle record the org signs (resolve-failed
      naming the step, or revoked; name-unknown for a name neither knows); prints its id and each target's state. A
      recipient relay on a private or loopback address that is not one of your relays is refused (see
      --allow-private-relays above); with --members, a recipient the org denies is policy-refused, a send a breaker trips "held <id> <rule>"
  resend --as <name> --relay <url>... [--id <id>] [--members <file>] [--policy <file>] [--auth <chain.json>] [--allow-private-relays] [--dir <home>]
      one flush of the identity's outbox, as a running edge makes: the exact bytes of every due target, through the
      outbox's retry and failover, the same id. --id first seals that envelope's failed targets again. Prints each
      envelope as send does, and "waiting <to,...> tries=<n> next_at=<n>" per send that has not resolved, or "nothing
      is waiting"; exits 1 with the reason of the first that has not landed, once all are printed
  inbox --once [--org <domain>]   with a live enterprise session: --as, every --relay and --trust-root (its root) its own
  inbox [release <seq> | drop <seq>] --as <name> --relay <url>... [--once] [--quarantined] [--group <group>] [--trust-root <domain|address>...] [--honor coding] [--accept-type <type>...] [--policy <file>] [--members <file>] [--allow-private-relays] [--doorbell-path] [--org <domain>] [--dir <home>]
      receives and prints "accept <id> <from> <root> <type> <body>", "reject <id> <code>" or "quarantined <id>
      <code>" per message, and "waiting <id> <code>: kept; ..." for one a later read delivers (resolve-failed, future-ts);
      a caveat fails closed (unknown-caveat) unless --honor names its profile. A <from> or
      <root> the name book knows prints as "<name> (ed25519:<8 hex>…)", a name's former address as "<name>? (…)
      WARNING: former address of <name>, replaced <time>"; any other address in full. A <from> whose principal
      has a handle this home resolved (send --to) and holds, unexpired, signed by the chain's root under
      the domain's pinned key prints "[<name> ]<handle> (ed25519:<8 hex>…)". --policy and --members are
      the org's records (verified at start, exit 2 with the code if not; the members file 0600, never served);
      --quarantined prints "<seq> <id> <from> <root> <rule>" per held row; release and drop are a person's, on a
      terminal (no-tty otherwise): the row, a question, then "<seq> <state> <reason>". Each accepted message
      moves the mtime of the doorbell, <home>/state/<name>/doorbell (empty, 0600); --doorbell-path prints
      "doorbell <absolute path>" first
  held list | held release <id> | held drop <id>   --as <name> --relay <url>... [--members <file>] [--policy <file>] [--auth <chain.json>] [--allow-private-relays] [--dir <home>]
      the held sends, "<id> <rule> <type> <to,...>"; release (--members: the deny list again) and drop as above
  inbox --watch [--exec <cmd> [--exec-timeout <s>]] --as <name> --relay <url>... [inbox's options but --once, --quarantined, release, drop]
      the live inbox, each accept line printed at once; reject, waiting and quarantined lines go to stderr. --exec runs <cmd>
      with sh -c per accepted message, "message <id> from <address>, type <type>" on its stdin (the MCP push notice's three fields; never the body), one
      run at a time, each for at most --exec-timeout seconds (default 120; 0: no limit): then SIGTERM, SIGKILL 5 s
      later, one stderr line each; a command that needs longer must background itself; the queue is unbounded. A
      failed run is one stderr line, and the watch goes on. --exec-timeout without --exec is accepted and ignored.
      It is the identity's one receiver: of it and an MCP server of the same identity, whichever starts second is
      refused busy; so it watches no doorbell: the doorbell serves a process that is not the receiver. SIGINT or
      SIGTERM: pending runs finish, then exit 0
  lookup <address|domain:<host>|handle> --as <name> --relay <url>... [--at <url>...] [--allow-private-relays] [--dir <home>]
      where an address's records live: the cache, then each relay a send asks (--at first), one line each, for the
      address and key records; for a domain, its TXT record and its org record at the origin; for a handle, those,
      its handle record, then its address's records: "<source> <found|none|refused|error> kind=<k> [...]"
  group create <name> --relay <url>... --rotation-key <address> [--root <address>...] [--ttl <s>] [--max-bytes <n>] [--retention <s>] | group add <name> <member> [--exp <unix seconds|+seconds>] [--relay-hint <url>...] | group remove <name> <member> | group rotate <name> | group keep <name> [--every <s>] [--once]   [--allow-private-relays] [--dir <home>]
      the identity <name> becomes a group (CLI only); members read it with inbox --group, post with send --to
  audit verify <file>
      recomputes an audit log's hash chain; prints "ok <n> lines" or the first bad line
  connect [--as <name>] [--label <text>] [--verbose] [--dir <home>]
      connects this machine's agent to its organisation with the console's one-time code, read from BAG_ORG_CODE or
      stdin, never the command line: "Connected as <label>", or exit 4 while the organisation's signer is to sign;
      --verbose adds the instance, the fingerprint and each relay's records
  sign-in <domain> [--instance <origin>] [--as <name>] [--label <text>] [--code] [--no-wait] [--dir <home>]
      signs in to the bag enterprise instance of <domain> (--instance pins the console origin) under a person's
      approval: prints the link, the code and the key's fingerprint; --code redeems a console code from BAG_ORG_CODE
      or stdin. Exit 4 while a person or the signer is to act (--no-wait returns at once; run it again to resume)
  sign-out [--org <domain>] [--dir <home>]
      ends the enterprise session (the address is revoked for good); removes its roots, files and session keys
  status [--org <domain>] [--chain | --plist | --crontab] [--dir <home>]
      with no --as: the enterprise session after one refresh tick; --chain prints the chain JSON, --plist and
      --crontab the hourly job. Exit 0 live, 3 ended or not signed in, 4 frozen, paused or waiting
  mcp [--dir <home>]
      the tools connect, sign_in, status and identities as a stdio MCP server, run from the package file whose
      sha256 you checked (bag.dev/install, step 2, writes it as PKG in $HOME/.bag/install/<name>.env):
      claude mcp add bag -- npx -y --package=<that file> bag mcp
  status --as <name> [--dir <home>]
      first, always, "doorbell <absolute path>"; then, from the identity's audit log, when its last subscription
      ended for good (three refusals in a row): "mailbox refused: <code> at <relay> after <n> refusals; edge
      errors <e>, last <code> at <time>"; else nothing more. It names a relay, not a mailbox, though the log's lines
      carry one: the identity's own and its groups' subscriptions share the log. A subscription that succeeds is not
      audited, so the line stays until a later subscribe retry line, whatever its mailbox, follows it
  status --home [--json] [--dir <home>]
      the whole home, one fact per line in this order: home, identities_file, the service (bag <version> pid <pid>
      since <start> contract <n> socket <path>, or "no service at <path>"), local_delivery on|off, each identity
      (key, custody file|keychain|agent, served by the service, open in a live window, spooled count), each
      local_pair, each window (host pid, Codex session id or none, its identities, its shim's pid) and each relay
      with its identities; --json the same as one object. Read-only: one hello, no key or Keychain read, no dialog;
      exit 0 whatever it finds. It names every identity of this home; never paste it into a message
  wake-hook --as <name> [--session auto|auto:codex] [--max <seconds>] [--exit-code <n>] [--no-idle-wake] [--print] [--dir <home>]
      for a host hook: polls <home>/state/<name>/doorbell once a second and compares its mtime with the one in
      <home>/state/<name>/wake-seen (0600), the last it reported; the first run takes the current mtime as the baseline.
      On a change it stores it, writes one stderr line telling the model to read the inbox and exits <n> (default 2, the
      code that wakes a Claude Code asyncRewake hook); at --max seconds (default 3500) it exits 0, silent (after
      one wake per mail-free stretch, unless --no-idle-wake: then no wake-idle is made or removed and the deadline is
      always silent). --print writes
      "doorbell <mtime>" on stdout per change instead and runs until SIGINT or SIGTERM. Opens no edge and no store;
      --session auto takes the name from the MCP server's session file (exit 1 if none); --session auto:codex, for a
      Codex Stop hook, names it from the session_id of the Stop JSON on stdin (exit 0 at once before the first tool call)
  wake-hook --session service [--max <seconds>] [--exit-code <n>] [--no-idle-wake] [--end] [--dir <home>]
      the same for the identity this session's bag service shim is bound to (<home>/run/shim/<host pid>.bound); an
      unbound session's hook exits 0 at once
  wake-hook --identities <file> [--max <seconds>] [--exit-code <n>] [--no-idle-wake] [--print]
      the same for every identity of an identities file, each by its own doorbell; a ring names the identity's label
  session-code --as <principal> --session auto [--dir <home>]: for a synchronous SessionStart hook, prints the grant request's code as JSON
  host install <claude-code|codex|omp> --as <name> [--relay <url>...] [--rendezvous <url>] [--trust-root <address>]... (--project <dir> | --user) [--mode worker|mcp [--session auto:codex --grant-caveat <caveat>...]] [--dir <home>]
      --relay is required but for an identity on this machine only, which takes none (a --relay or --rendezvous for
      it is refused): its entry keeps relays [] and nothing is republished;
      claude-code --project <dir>: the MCP server in <dir>/.mcp.json and a SessionStart and a Stop wake-hook in
      <dir>/.claude/settings.json; codex --user [--mode worker|mcp]: worker (the default; Codex has no idle wake) prints
      the inbox --watch --exec 'codex exec ...' line and writes nothing, mcp writes ~/.codex/config.toml and a Stop
      hook in ~/.codex/hooks.json (a turn that ends waits up to 30 s for mail; trust it with /hooks in Codex); mcp is
      the plain identity, as claude-code's, which can pair; with --session auto:codex and --grant-caveat, one Codex
      session per server, under the principal; omp --project
      <dir>: the MCP server in <dir>/.omp/mcp.json and <dir>/.omp/hooks/pre/bag-wake.js, a link to the wake
      extension in <home>/package/, which starts one turn per delivered message (docs/host-omp.md).
      Merges into what is there, a second run changes nothing and says so; any other place is
      "not documented yet". claude-code --identities <file> [--label <label>] adds the identity to an identities
      file (absolute, outside the project, 0600) and wires the server and the hook to the file
  host install <claude-code|codex|omp> --user [--sandbox (claude-code only)] [--dir <home>]
      with no --as: the bag service's shim for every identity of the home, once per user (claude-code: ~/.claude.json,
      a SessionStart, Stop and UserPromptSubmit hook and deny rules for <home>/run in ~/.claude/settings.json, --sandbox
      turning its sandbox on; codex: ~/.codex/config.toml and a Stop hook; omp: ~/.omp/agent/mcp.json). The --project
      forms stay as the rollback. From the package, every install stages <home>/package/versions/<version>/ once
  host migrate [--project <dir>...] [--sandbox] [--dir <home>] | host migrate --undo <stamp> [--dir <home>]
      on a terminal after one y: every per-folder entry this home wrote (--project, install/*.env, state/*/mcp.lock,
      the Codex table) moved to the user-scope shim; entries of another home are left; a label with two sets of
      settings is exists; each file backed up and journalled in <home>/migrate/<stamp>.json; prints a bootout line per
      old keep job. --undo puts every journalled path back (stale-record when one changed since)
  host install service [--dir <home>]
      prints the login agent that starts the bag service (a launchd plist, a systemd user unit) and the line that loads
      it; writes nothing
  host remove claude-code --project <dir> --identities <file> --label <label>
      takes the identity out of the file; no key, home or state is touched
  host remove omp --as <name> --project <dir>
      takes that identity's mcpServers.bag out of <dir>/.omp/mcp.json and bag's wake link out of .omp/hooks/pre/
  host remove <claude-code|codex|omp> --user [--dir <home>]
      takes this home's shim entry and bag's service hooks out of the host's user files; every other server and
      hook stays, and so do the deny rules for <home>/run; a bag entry that is not this home's shim is left, named
  health <relay-url>
      prints "ok" when the relay answers its health probe
  telemetry on | off | status | preview [--date <YYYY-MM-DD>] | send | forget
      off until a person turns it on, one choice and one install id per machine, whatever the home: on and off write
      ~/.bag/telemetry.json (0600), on with a random install id, off removing it, the spool of counts
      (~/.bag/telemetry-counts.jsonl) and the sender's mark; each prints "telemetry <on|off> reason=<reason>
      choice=<on|off|none> id=<id|none> spool=<bytes> sent=<date|none>", the id an erasure request names, and off
      then names the id it removed. preview prints the exact report for a UTC date (today, or --date, up to 7 days
      back) and, on stderr, its size. While it is on, each finished UTC day's report goes once to telemetry.bag.dev
      from 01:05 UTC: a command line then starts send detached, which sends what is due and prints nothing. forget
      turns it off, then asks telemetry.bag.dev to erase every report under the id. AC_TELEMETRY=off, DO_NOT_TRACK
      and CI turn it off whatever the file says. While it is on, each command line, how long it took and the audit
      lines, relay calls and pairings it made are counted. While no choice is made, a command a person runs at a
      terminal, or host install, prints a notice once per machine that names this preview
  help (or --help, -h)
      prints this text
  version (or --version)
      prints "bag <version> <commit>": the package's version and the commit it was built from, or, run from
      source, "bag source" and the checkout's commit ("unknown" when no .git directory is readable)

With a bag service in the home (<home>/run/service.sock answers), every command that writes an identity (pair, peer,
inbox, held, send, resend, unpair, lookup, logout, record, init, restore, onboard, keys rotate and prune, group,
identity relays, remove and custody) borrows it from the service (service/lend) and gives it back after; held while a
window is bound to it. publish, and such a command that names no identity (record keep --identities), is refused held
whenever a service answers: none is there to lend.

The home is --dir, else $AC_HOME, else ~/.bag: keys in <home>/keys (0600 files in a 0700 directory), or in a
keychain item that <home>/keychain/<name>.json names, or in the agent (<home>/agent/<name>.json holds the public
halves; the keys live in the agent for a login window, and a command that signs as that identity refuses it); an
identity's edge state in <home>/state/<name>/ (edge.sqlite, audit.jsonl); the name book in <home>/names.json. An
identity signs as its own root, or as a session under a chain (send --auth). Errors exit 1 with
"bag: <code>: <detail>" on stderr (the enterprise commands: 2 usage, 3 ended, 4 waiting).`

type Command = (args: readonly string[], io: Io) => number | Promise<number>

const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ['keygen', keygen],
  ['init', init],
  ['restore', restore],
  ['address', address],
  ['keys', keys],
  ['login', login],
  ['logout', logout],
  ['grant', grant],
  ['name', name],
  ['pair', pair],
  ['peer', peer],
  ['unpair', unpair],
  ['local-delivery', localDelivery],
  ['identity', identity],
  ['pairings', pairings],
  ['record', record],
  ['publish', publish],
  ['delegate', delegate],
  ['onboard', onboard],
  ['group', group],
  ['send', send],
  ['resend', resend],
  ['inbox', (args, io) => (args.some((a) => /^--(watch$|exec($|=))/.test(a)) ? watch : inbox)(args, io)],
  ['held', held],
  ['audit', audit],
  ['status', status],
  ['wake-hook', wakeHook],
  ['card-hook', cardHook],
  ['session-code', sessionCode],
  ['host', hostInstall],
  ['lookup', lookup],
  ['health', health],
  ['telemetry', telemetry],
  ['connect', connect],
  ['sign-in', signIn],
  ['sign-out', signOut],
  ['mcp', mcp],
])

/** The enterprise commands, whose usage errors exit 2 as the bag enterprise contract's (status with no --as among them). */
const exitsTwo = ([name = '', ...rest]: readonly string[]): boolean =>
  ['connect', 'sign-in', 'sign-out', 'mcp'].includes(name) ||
  (name === 'status' && !rest.some((a) => /^--as(=|$)/.test(a)))

/** The code an error is reported with: its own from the closed set, the CLI's, a system errno, or `error`. */
export function codeOf(e: unknown): string {
  if (isAcError(e) || e instanceof CliError) return e.code
  if (e instanceof RelayError) return e.code ?? (e.status === 0 ? 'unreachable' : `http-${e.status}`)
  const errno = (e as { code?: unknown } | null)?.code
  return typeof errno === 'string' ? errno : 'error'
}

/** The detail of an error: its message without the leading "<code>: " that the core's and the edge's carry. */
export function detailOf(e: unknown, code: string): string {
  const message = e instanceof Error ? e.message : String(e)
  return message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message
}

/**
 * Runs one command line and returns its exit status. While the machine's telemetry is on (the edge's telemetry.ts), it
 * counts the line by its verb, exit and code, and how long it took, beside what the command's edge counts; then, when
 * a day's report is due (telemetryDue), it starts `telemetry send` detached (io.spawnSender) and never waits for it.
 */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const counting = startTelemetry(io.env, io.clock)
  const start = performance.now()
  let exit = 1
  let code = 'ok'
  startRun()
  try {
    exit = await dispatch(argv, io)
    return exit
  } catch (e) {
    code = codeOf(e)
    // A relay call with no answer: the transport's code is in the detail, and its words follow.
    const transport = transportOf(e)
    io.err(`bag: ${code}: ${detailOf(e, code)}${transport === null ? '' : `; ${causeWords(transport)}`}`)
    if (e instanceof UsageError)
      io.err(`run "${programName('bag', String(process.argv[1]))} help" for the commands`)
    const own = e instanceof EnterpriseError ? e.exit : 1
    exit = e instanceof PolicyFileError || (e instanceof UsageError && exitsTwo(argv)) ? 2 : own
    return exit
  } finally {
    if (counting) {
      countTelemetry('cli', [verbOf(argv), String(exit), code])
      countDuration('cli_durations', verbOf(argv), performance.now() - start)
      stopTelemetry()
      if (argv[0] !== 'telemetry' && telemetryDue(io.env, io.clock)) io.spawnSender?.()
    }
  }
}

async function dispatch(argv: readonly string[], io: Io): Promise<number> {
  const [name, ...rest] = argv
  if (name === 'help' || argv.includes('--help') || argv.includes('-h')) {
    io.out(USAGE)
    return 0
  }
  if (name === 'version' || name === '--version') {
    io.out(versionLine())
    return 0
  }
  const command = COMMANDS.get(name ?? '')
  if (command === undefined) {
    throw new UsageError(name === undefined ? 'no command' : `no command ${JSON.stringify(name)}`)
  }
  // With a bag service in the home, an identity act runs on the identity the service lends it (service.ts).
  const pending = leaseFor(argv, io)
  const lease = pending === null ? null : await pending
  let exit = 1
  try {
    exit = await command(rest, io)
  } finally {
    await lease?.end()
  }
  if ((io.isTty && name !== 'telemetry' && name !== 'mcp') || name === 'host') notice(io)
  return exit
}
