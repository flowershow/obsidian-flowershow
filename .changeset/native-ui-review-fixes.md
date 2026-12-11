---
"flowershow": patch
---

Rebuild the publish status window with Obsidian's own components instead of React and Material UI, which cuts the plugin from 1.7 MB to under 60 KB. Settings now show up in Obsidian's settings search (Obsidian 1.13 and later). Wikilink rewriting no longer uses a regex lookbehind, which iOS before 16.4 can't run. Release files now carry GitHub artifact attestations.
