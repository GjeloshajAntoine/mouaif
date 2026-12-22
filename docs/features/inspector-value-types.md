# Inspector value types

## Overview

Inspector chooses its controls from the property and its current value. You can always type any valid CSS value instead.

| Value | Controls |
| --- | --- |
| One number, such as `18px` or `0.5` | **−** and **+**, plus a unit menu when other units apply |
| Colour | Colour picker |
| Keyword, for common properties such as `display`, `position` or `text-align` | One chip per keyword |
| Anything else, such as `box-shadow` or `calc()` | Text field |

Values [already used on the page](./inspector-value-suggestions.md) are listed for every kind.

![The Style tab at 360 px with the display declaration open and keyword suggestions below its value](./images/inspector/value-keyword-360.png)

## Usage

1. Select an element in [Styles](./inspector-styles.md).
2. Open the **Style** tab and tap a declaration, such as `display: flex`.
3. Tap a suggestion or type a value. Typing filters the suggestions.
4. Tap **Tools** for the step buttons, colour picker or keyword chips, and for **!important**.
5. Tap **Back** to close the editor and keep the change.

The same controls appear when you tap **⋯** beside a property in **Applied styles**.

## Behavior

- **Editing a rule changes only this element.** The editor says **Inline override · this element only**, and the stylesheet rule stays as it is.
- **To switch to another kind of value, type it.** For example, replace `18px` with `120%` or `inherit`.

## Related

- [Adjust a number in Inspector](./inspector-value-rail.md)
- [Inspector value suggestions](./inspector-value-suggestions.md)
- [Inspector non-destructive editing](./inspector-non-destructive-editing.md)
