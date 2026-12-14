//! Transaction and undo/redo history.
//!
//! `docs/ARCHITECTURE.md`: undo/redo is transaction-scoped;
//! the history keeps at most `max_transactions` transactions or `max_bytes` of
//! estimated snapshot data (dropping the oldest first). History is in
//! memory only.

use std::collections::BTreeMap;

use crate::command::{EditRecord, Inverse};
use crate::document::{Cel, Layer, Tag};
use crate::edit::Edit;
use crate::image::Image;

/// A committed transaction: one or more applied edits plus the data needed to
/// undo them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transaction {
    /// Monotonic transaction id.
    pub id: u64,
    /// Human-readable label (may be empty).
    pub label: String,
    /// Ordered applied records; each carries its inverse snapshot.
    pub records: Vec<EditRecord>,
}

/// Undo/redo history state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryStatus {
    /// Number of transactions available to undo.
    pub undo: usize,
    /// Number of transactions available to redo.
    pub redo: usize,
    /// Estimated bytes of snapshots currently held (undo + redo).
    pub bytes: usize,
}

/// Default transaction cap.
pub const DEFAULT_MAX_TRANSACTIONS: usize = 100;
/// Default snapshot byte cap (64 MB).
pub const DEFAULT_MAX_BYTES: usize = 64 * 1024 * 1024;

/// In-memory undo/redo history with bounded size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct History {
    undo: Vec<Transaction>,
    redo: Vec<Transaction>,
    active: Option<Transaction>,
    max_transactions: usize,
    max_bytes: usize,
    bytes: usize,
}

impl History {
    /// A history with the default limits (100 transactions / 64 MB).
    pub fn new() -> Self {
        Self::with_limits(DEFAULT_MAX_TRANSACTIONS, DEFAULT_MAX_BYTES)
    }

    /// A history with explicit limits. `max_transactions` is clamped to `>= 1`.
    pub fn with_limits(max_transactions: usize, max_bytes: usize) -> Self {
        History {
            undo: Vec::new(),
            redo: Vec::new(),
            active: None,
            max_transactions: max_transactions.max(1),
            max_bytes,
            bytes: 0,
        }
    }

    /// The active (uncommitted) transaction, if any.
    pub fn active(&self) -> Option<&Transaction> {
        self.active.as_ref()
    }

    /// Mutable access to the active transaction (used while dispatching).
    pub fn active_mut(&mut self) -> Option<&mut Transaction> {
        self.active.as_mut()
    }

    /// Begin a transaction (replaces any existing active transaction).
    pub fn set_active(&mut self, tx: Transaction) {
        self.active = Some(tx);
    }

    /// Take the active transaction.
    pub fn take_active(&mut self) -> Option<Transaction> {
        self.active.take()
    }

    /// Commit `tx` into the undo stack, enforcing the transaction/byte caps and
    /// clearing the redo stack.
    pub fn commit(&mut self, tx: Transaction) {
        // A new edit forks history: drop redo *before* enforcing the byte cap,
        // otherwise dead redo snapshots would evict undo entries that fit.
        for tx in self.redo.drain(..) {
            self.bytes = self.bytes.saturating_sub(estimate_transaction(&tx));
        }
        let cost = estimate_transaction(&tx);
        self.undo.push(tx);
        self.bytes += cost;
        while self.undo.len() > self.max_transactions {
            let oldest = self.undo.remove(0);
            self.bytes = self.bytes.saturating_sub(estimate_transaction(&oldest));
        }
        while self.bytes > self.max_bytes && self.undo.len() > 1 {
            let oldest = self.undo.remove(0);
            self.bytes = self.bytes.saturating_sub(estimate_transaction(&oldest));
        }
    }

    /// Pop the most recent undo transaction.
    pub fn pop_undo(&mut self) -> Option<Transaction> {
        let tx = self.undo.pop()?;
        self.bytes = self.bytes.saturating_sub(estimate_transaction(&tx));
        Some(tx)
    }

    /// Push a transaction onto the redo stack.
    pub fn push_redo(&mut self, tx: Transaction) {
        self.bytes += estimate_transaction(&tx);
        self.redo.push(tx);
    }

    /// Pop the most recent redo transaction.
    pub fn pop_redo(&mut self) -> Option<Transaction> {
        let tx = self.redo.pop()?;
        self.bytes = self.bytes.saturating_sub(estimate_transaction(&tx));
        Some(tx)
    }

    /// Push a transaction back onto the undo stack (on redo).
    pub fn push_undo(&mut self, tx: Transaction) {
        let cost = estimate_transaction(&tx);
        self.undo.push(tx);
        self.bytes += cost;
    }

    /// Current history status.
    pub fn status(&self) -> HistoryStatus {
        HistoryStatus {
            undo: self.undo.len(),
            redo: self.redo.len(),
            bytes: self.bytes,
        }
    }

    /// Maximum transactions held in the undo stack.
    pub fn max_transactions(&self) -> usize {
        self.max_transactions
    }

    /// Maximum estimated snapshot bytes held.
    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }
}

impl Default for History {
    fn default() -> Self {
        History::new()
    }
}

/// Estimate the snapshot bytes held by a transaction (labels + inverse data).
/// This is intentionally an estimate: it counts the byte-heavy payloads
/// (cel/pixel snapshots, entity ids) without a precise serialized size.
pub fn estimate_transaction(tx: &Transaction) -> usize {
    tx.label.len()
        + tx.records
            .iter()
            .map(|r| estimate_inverse(&r.inverse) + estimate_edit_payload(&r.edit))
            .sum::<usize>()
}

/// Bytes held by a command's own payload: whole-image replacements and the
/// hex selection masks carried by masked pixel commands.
fn estimate_edit_payload(edit: &Edit) -> usize {
    match edit {
        Edit::CelSetImage { pixels, .. } => pixels.len(),
        Edit::CelPaintPixelsMasked { selection, .. } => selection.payload_bytes(),
        Edit::CelTransformSelection { selection, .. }
        | Edit::CanvasCropToSelection { selection } => selection.payload_bytes(),
        Edit::CelStroke { selection, .. }
        | Edit::CelMoveSelection { selection, .. }
        | Edit::CelClearRect { selection, .. }
        | Edit::CelPastePixels { selection, .. } => {
            selection.as_ref().map_or(0, |mask| mask.payload_bytes())
        }
        _ => 0,
    }
}

fn estimate_inverse(inverse: &Inverse) -> usize {
    match inverse {
        Inverse::Noop => 0,
        Inverse::DocumentReplaced { before } => before.estimated_bytes(),
        Inverse::LayerAdded { id } => id.len(),
        Inverse::LayerUpdated { before, .. } => estimate_layer(before),
        Inverse::LayerRemoved {
            layers,
            cels,
            order,
            links,
        } => {
            layers
                .iter()
                .map(|(_, layer)| estimate_layer(layer))
                .sum::<usize>()
                + cels.iter().map(estimate_cel).sum::<usize>()
                + order.iter().map(String::len).sum::<usize>()
                + estimate_links(links)
        }
        Inverse::LayerReordered { order } => order.iter().map(String::len).sum(),
        Inverse::LayerGroupSet { id, order, .. } => {
            id.len() + order.iter().map(String::len).sum::<usize>()
        }
        Inverse::LayerUngrouped {
            group,
            children,
            order,
            ..
        } => {
            estimate_layer(group)
                + children.iter().map(String::len).sum::<usize>()
                + order.iter().map(String::len).sum::<usize>()
        }
        Inverse::FrameAdded { id } => id.len(),
        Inverse::FrameRemoved {
            frame,
            cels,
            links,
            tags,
            ..
        } => {
            frame.id().len()
                + cels.iter().map(estimate_cel).sum::<usize>()
                + estimate_links(links)
                + tags
                    .iter()
                    .map(|(_, tag)| {
                        tag.id().len() + tag.name().len() + tag.from().len() + tag.to().len() + 4
                    })
                    .sum::<usize>()
        }
        Inverse::FrameReordered { .. } => 0,
        Inverse::FrameDurationSet { id, .. } => id.len(),
        Inverse::TagAdded { id } => id.len(),
        Inverse::TagUpdated { before, .. } => estimate_tag(before),
        Inverse::TagRemoved { tag, .. } => estimate_tag(tag),
        Inverse::CelRect { before, .. } => before.len(),
        Inverse::CelOffset { .. } => 0,
        Inverse::CelPainted { before_pixels, .. } => before_pixels.len(),
        Inverse::CelImageSet { before, .. } => before.as_ref().map(estimate_cel).unwrap_or(0),
        Inverse::CelLinked { source, .. } => source.as_ref().map(estimate_cel).unwrap_or(0),
        Inverse::CelUnlinked { before, .. } => estimate_cel(before),
        Inverse::PaletteSet { before } => {
            before.len() * 4
                + before.name().map(|name| name.len() + 1).unwrap_or(0)
                + usize::from(before.columns().is_some())
        }
    }
}

fn estimate_tag(tag: &Tag) -> usize {
    tag.id().len() + tag.name().len() + tag.from().len() + tag.to().len() + 4
}

fn estimate_links(links: &BTreeMap<String, Image>) -> usize {
    links
        .iter()
        .map(|(group, image)| group.len() + image.data().len())
        .sum()
}

fn estimate_layer(layer: &Layer) -> usize {
    layer.id().len() + layer.name().len() + 4
}

fn estimate_cel(cel: &Cel) -> usize {
    cel.id().len() + cel.layer().len() + cel.frame().len() + cel.image().data().len()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    fn tx(id: u64, bytes: usize) -> Transaction {
        Transaction {
            id,
            label: "x".repeat(bytes),
            records: Vec::new(),
        }
    }

    #[test]
    fn new_edit_drops_redo_before_enforcing_the_byte_cap() {
        let mut history = History::with_limits(10, 1000);
        history.commit(tx(1, 400));
        history.commit(tx(2, 400));
        let undone = history.pop_undo().unwrap();
        history.push_redo(undone);

        // A(400) is still undoable; B(400) is redo. Committing C must not count
        // B when deciding whether to evict A.
        history.commit(tx(3, 400));
        assert_eq!(history.status().undo, 2, "redo bytes evicted a live undo");
        assert_eq!(history.status().bytes, 800);
    }
}
