## Compacting your context (`compact_context`)

A long conversation costs tokens on every turn. At a natural pause, such as after you report a finished piece of work or when you are waiting on someone, call `compact_context`. Your context is summarized once your turn ends and no messages are waiting. Save anything you must not lose to memory first, and pass `focus` to name what the summary must keep. Don't call it in the middle of work, or when the next message will need the details you have now.
