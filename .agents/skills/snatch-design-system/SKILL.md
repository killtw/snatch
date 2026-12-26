---
name: snatch-design-system
description: Apply the Kami design system and verify rendered layouts when editing Snatch under apps/web.
---

1. Read the root DESIGN.md before editing anything under apps/web. Check the affected themes, panes and keyboard controls.
2. Use only the design tokens in apps/web/src/tokens.css. Keep raw spacing, radius, font size and hex values out of components. Update DESIGN.md with any token changes.
3. After every UI change, render the real app with populated fixtures in headless Chromium. Capture 1440x900 and 390x844 PNGs outside the repository. Inspect alignment, spacing, type hierarchy, contrast and mobile overflow. Check the affected controls and drawer with the keyboard. Fix issues and repeat before finishing.
