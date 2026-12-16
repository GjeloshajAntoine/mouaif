# Returning from a chat to the list

## Overview

Opening a chat from the **Chats** tab and going back now returns to the same list: the same scroll position, the same open search, the same per-card filter, and no "loading chats…" flash. The chat slides in from the right when it opens, and the list slides back in from the left when you leave it, so the two read as one stack of pages.

Before this, opening a chat unmounted the Chats tab. Back rebuilt it from the network: every card showed "loading chats…", the cards replayed their entrance animation, and the list was scrolled back to the top.

## Usage

- Tap a chat (or **+ New chat**) on a project card. The chat slides in.
- Tap the chat header's Back arrow, or use the system Back gesture. The list slides back in where you left it.
- The list refreshes in the background when it comes back, so a renamed, new or deleted chat shows up without a loading state.
- With **Reduce motion** turned on in the system settings, both moves are instant.

The list is kept through every full-page screen reached from it: a chat, a project settings page opened from that chat, another chat linked from it, the folder picker. Leaving through a tab (Inspector or Settings) drops it, and the next visit to Chats loads it fresh.
