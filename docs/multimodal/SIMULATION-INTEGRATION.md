# Simulation integration

| Model | What it takes | How media is used |
|---|---|---|
| Ad (TinyTroupe) | Ads of format text, image, video script, **video**, **audio** (`mediaAssetId`) | Personas see the storyboard and hear the transcript; expert critique; timestamp feedback |
| Idea (Concordia) | `inputs.media` (up to 5 files) | "Media" evidence grounds personas and the scenario |
| Reaction (MiroFish engine) | `inputs.media` (up to 5) | Same evidence source |
| Market (AgentSociety, Mesa) | No files | Smart brief suggests price and markets instead |

- Runs refuse to start until every file is `ready` (prepare and run both check).
- The media service is **not** in `ENGINE-REGISTRY.json`: the registry lists the brief's simulation engines; media is a
  supporting service.
- Engines receive descriptions and transcripts, never the business's raw file names or links.
- Persona chat about specific frames is deferred: only the mock engine implements `ask()` today.
