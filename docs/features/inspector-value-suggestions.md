# Inspector value suggestions

## Overview

While you edit a property, Inspector lists values the page already uses for it under **Used on this page**. Tap one to apply it, so your change matches the rest of the design.

![The colour editor at 360 px with a colour picker and five colours already used on the page](./images/inspector/value-colour-360.png)

## Usage

1. Select an element in [Styles](./inspector-styles.md) and tap **⋯** beside a property in **Applied styles**.
2. Under **Used on this page**, tap a value. It applies at once, and the highlighted chip is the value in the field.
3. For a colour, tap **Pick colour** to choose one that isn't listed.

## Behavior

- **Up to eight values are listed**, most used first.
- **They come from the rules Inspector read for the selected element**, including rules it inherits from. A value used only by unrelated elements may be missing.
- **CSS variables appear as written**, such as `var(--ink)`. Choosing one keeps the link to the variable.
- **Nothing is listed** when Inspector found no value for that property.

## Related

- [Adjust a number in Inspector](./inspector-value-rail.md)
- [Inspector value types](./inspector-value-types.md)
- [Inspector non-destructive editing](./inspector-non-destructive-editing.md)
- [Inspector Styles panel](./inspector-styles.md)
