# DATA-PROTECTION: what Prove and Launch puts in place

This is the plan, not legal advice. Have a privacy lawyer review it before the first paying client, especially for the dental (HIPAA) work.

## 1. Laws that likely apply (US first)

| Area | Law or rule | Why it applies to us |
|---|---|---|
| Health data | **HIPAA** | Dental front-desk agents (e.g. Lawrence) handle patient information. We'd be a business associate, so we need Business Associate Agreements (BAAs) with clinics and with every vendor that touches that data |
| State privacy | CCPA/CPRA (California), Texas TDPSA and other state laws | Lead and contact data on people |
| Calls and texts | **TCPA**, A2P 10DLC registration, Do Not Call lists | Sales dialing and agent texting |
| Call recording | One-party vs two-party consent states | Recorded calls: announce recording on every call |
| Email | CAN-SPAM | Outreach emails need opt-out and sender identity |
| Payments | PCI DSS (through Stripe) | We never touch card numbers; Stripe Checkout/Elements keep us at the lightest level |
| Outside the US later | GDPR (EU/UK), NDPA (Nigeria) | When we sell outside the US |

## 2. Controls we build in

**Collect less**
- Only collect what a feature needs. Lead data is fetched cache-first, only where provider terms allow storing it.
- No sensitive data in logs, analytics, URLs or error reports. Microsoft Clarity runs in strict masking mode.

**Lock it down**
- Encryption in transit (TLS 1.2+) and at rest (AES-256), with field-level encryption for health data, call recordings and transcripts.
- tenant_id plus row-level security on every table; one client never sees another's data.
- Least-privilege roles, MFA, and access to client data by our team only through logged, time-limited support access the client grants.
- Keys in a secret manager, rotated on a schedule.

**AI and vendors**
- Mask personal data before it goes to a model, where the task allows.
- Use only model providers whose terms say client data isn't used for training, and turn on zero data retention where offered. Health data goes only to vendors that sign a BAA.
- A public subprocessors list (Supabase, Vercel, Stripe, Resend, Telnyx, model providers and the rest), reviewed before any new vendor is added.

**Give people control**
- Clients can export or delete their data. Requests from individuals (access, deletion, opt-out) are handled within the legal deadline, with a tracked log.
- Unsubscribe and Do-Not-Call honored across every channel at once.

**Keep only what's needed**
- A retention schedule, deleted automatically: e.g. call recordings 90 days unless the client sets otherwise, raw provider lookups per provider terms, audit logs 1 year, deleted-account data purged within 30 days. The client can set stricter limits.

**Be ready for incidents**
- Written incident response plan: detect, contain, assess, notify, fix, review.
- Breach notices on time: HIPAA within 60 days of discovery, and state laws vary, so the plan lists each deadline.
- Encrypted backups, with a restore tested monthly.

## 3. Paperwork to have before launch
- Privacy Policy and Terms of Service, including the simulation disclaimer
- Data Processing Agreement (DPA) for clients
- Business Associate Agreement template, plus signed BAAs from health-data vendors
- Subprocessor list
- Incident response plan
- AI use disclosure: agents are always labelled as AI

## 4. Later, as we grow
SOC 2 Type II (most mid-size buyers ask for it) and a yearly outside penetration test.

## 5. Who owns it
security-officer checks every control is real, not just written, and reports gaps as `S-` findings. The owner signs off on policies and vendor choices.
