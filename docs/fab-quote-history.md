# JLCPCB quote history

In **Manufacturing → Order review**, use **JLCPCB quote history** to compare bare-board prices at different quantities. Select the saved fabrication ZIP used for the quote, then record the vendor's total, currency, lead time, and settings (including whether shipping and tax are included). Entries are kept in the local daemon profile, not checked into the board repository.

FabDesk checks that the ZIP matches the saved PCB using the release manifest or the ZIP and CAM export receipts. A PCB edit or a replaced ZIP cannot inherit an old quote. Earlier records remain visible; a file match is not a guarantee that the vendor still honors a price. Untracked or old exports without current receipts need to be regenerated before recording a new quote.

This is for saved single-board bare-PCB packages. It does not cover separately uploaded assembly files, multi-board projects, live quotes, uploads, ordering, or payments. It does not replace the manufacturing readiness checks or supplier review.
