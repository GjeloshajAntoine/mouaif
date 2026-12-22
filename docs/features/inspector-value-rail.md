# Adjust a number in Inspector

## Overview

When a property holds a single number, such as `font-size: 18px`, Inspector adds step buttons and a unit menu below the value field. Each valid change shows on the open page at once and never touches your project files.

![The font-size editor at 360 px with minus and plus buttons, a unit menu, and the size used on the page](./images/inspector/value-number-360.png)

## Usage

1. Select an element in [Styles](./inspector-styles.md).
2. In **Applied styles**, tap **⋯** beside a property. For quick changes, use the **−** and **+** in the row instead.
3. In the editor, tap **−** or **+** to change the number by 1, or type an exact value.
4. Use the menu beside the buttons to change the unit.
5. Tap **Back** to close. Your change stays on the page until you undo it or reload.

## Behavior

- **Changing the unit keeps the number.** `16px` becomes `16rem`, which is much larger. Type the converted value if you want the same size.
- **The unit menu depends on the value.** Lengths offer `px`, `rem` and `em`, times `ms` and `s`, and angles `deg`, `turn` and `rad`. Other units can be typed.
- **Values with several numbers use the text field.** `padding: 8px 12px` has no step buttons in the editor, but **−** and **+** in its row change every number together.
- **An invalid value is not applied.** The editor shows an error, and the page keeps its last valid value.

## Related

- [Inspector value suggestions](./inspector-value-suggestions.md): reuse values from the page.
- [Inspector value types](./inspector-value-types.md): which controls each kind of value gets.
- [Inspector non-destructive editing](./inspector-non-destructive-editing.md): undo a change.
- [Inspector Styles panel](./inspector-styles.md)
