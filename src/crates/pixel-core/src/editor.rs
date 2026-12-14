//! The `Editor` / command bus: the single mutation entry point shared by the
//! MCP, CLI, and UI layers.
//!
//! All edits go through [`Editor::dispatch`] and are grouped into transactions
//! with undo/redo (see `docs/ARCHITECTURE.md`).

use crate::command::{apply_inverse, EditRecord, Inverse};
use crate::document::Document;
use crate::edit::{CommandEffect, Edit};
use crate::error::Error;
use crate::history::{History, HistoryStatus, Transaction};

/// The command bus. Owns the document and its history; every mutation is a
/// dispatched [`Edit`] and is therefore undoable.
#[derive(Debug, Clone)]
pub struct Editor {
    document: Document,
    history: History,
    next_transaction_id: u64,
    /// Id of the last committed / undone / redone transaction, for shell state
    /// (selection) that follows document history without joining it.
    last_commit_id: Option<u64>,
    last_undo_id: Option<u64>,
    last_redo_id: Option<u64>,
}

impl Editor {
    /// Create an editor over `document` with the default history limits
    /// (100 transactions / 64 MB).
    pub fn new(document: Document) -> Self {
        Editor {
            document,
            history: History::new(),
            next_transaction_id: 1,
            last_commit_id: None,
            last_undo_id: None,
            last_redo_id: None,
        }
    }

    /// Create an editor with explicit history limits.
    pub fn with_history_limits(
        document: Document,
        max_transactions: usize,
        max_bytes: usize,
    ) -> Self {
        Editor {
            document,
            history: History::with_limits(max_transactions, max_bytes),
            next_transaction_id: 1,
            last_commit_id: None,
            last_undo_id: None,
            last_redo_id: None,
        }
    }

    /// Immutable access to the current document.
    pub fn document(&self) -> &Document {
        &self.document
    }

    /// Set the document background color. Metadata, not an edit: it bumps the
    /// revision but creates no undo step . Refused during an active
    /// transaction because rollback only replays edit inverses.
    pub fn set_background_color(&mut self, color: crate::color::Color) -> Result<(), Error> {
        if self.history.active().is_some() {
            return Err(Error::Conflict(
                "background cannot change during a transaction".to_string(),
            ));
        }
        self.document.set_background_color(color);
        Ok(())
    }

    /// Set the stable project id (identity metadata; not an edit, no revision
    /// bump, not undoable — ).
    pub fn set_project_id(&mut self, id: Option<String>) -> Result<(), Error> {
        self.document.set_project_id(id)
    }

    /// Replace author/license metadata (not an edit: no revision bump, no
    /// undo step; preserved in the manifest on save).
    pub fn set_author(&mut self, author: Option<crate::document::DocumentAuthor>) {
        self.document.set_author(author);
    }

    /// Rename the document (metadata; not an undoable edit, but it bumps the
    /// revision). Refused once a transaction has recorded edits: rollback only
    /// replays edits, so a name changed after them would survive the rollback.
    /// An empty transaction is allowed: pointerdown opens one before a
    /// focused rename input fires its `change` (blur), and there is nothing to
    /// roll back yet.
    pub fn set_name(&mut self, name: impl Into<String>) -> Result<(), Error> {
        if self
            .history
            .active()
            .is_some_and(|transaction| !transaction.records.is_empty())
        {
            return Err(Error::Conflict(
                "document name cannot change after a transaction records edits".to_string(),
            ));
        }
        self.document.set_name(name)
    }

    /// True while a transaction is active.
    pub fn is_in_transaction(&self) -> bool {
        self.history.active().is_some()
    }

    /// Dispatch a single edit.
    ///
    /// Without an active transaction the edit runs as its own implicit
    /// transaction (one revision bump on commit). With an active transaction
    /// the edit is appended to it; a single revision bump happens on commit.
    pub fn dispatch(&mut self, edit: Edit) -> Result<CommandEffect, Error> {
        self.dispatch_inner(edit, None)
    }

    /// Dispatch an edit guarded by an expected revision (optimistic concurrency check).
    /// Returns [`Error::Conflict`] when `self.document.revision` differs.
    pub fn dispatch_expecting(
        &mut self,
        edit: Edit,
        expected_revision: u64,
    ) -> Result<CommandEffect, Error> {
        self.dispatch_inner(edit, Some(expected_revision))
    }

    fn dispatch_inner(
        &mut self,
        edit: Edit,
        expected_revision: Option<u64>,
    ) -> Result<CommandEffect, Error> {
        if let Some(expected) = expected_revision {
            if self.document.revision() != expected {
                return Err(Error::Conflict(format!(
                    "revision {} != expected {expected}",
                    self.document.revision()
                )));
            }
        }

        if self.history.active().is_some() {
            let (effect, inverse) = edit.apply(&mut self.document)?;
            // A no-op has nothing to revert; keep it out of the transaction so
            // it cannot become an empty undo step.
            if matches!(inverse, Inverse::Noop) {
                return Ok(effect);
            }
            if let Some(active) = self.history.active_mut() {
                active.records.push(EditRecord { edit, inverse });
            }
            Ok(effect)
        } else {
            let (effect, inverse) = edit.apply(&mut self.document)?;
            if matches!(inverse, Inverse::Noop) {
                return Ok(effect);
            }
            let tx = Transaction {
                id: self.next_transaction_id,
                label: String::new(),
                records: vec![EditRecord { edit, inverse }],
            };
            self.next_transaction_id += 1;
            self.commit(tx)?;
            Ok(effect)
        }
    }

    /// Begin a transaction. Returns its id; conflicts if one is already active.
    pub fn transaction_begin(&mut self, label: Option<String>) -> Result<u64, Error> {
        if self.history.active().is_some() {
            return Err(Error::Conflict(
                "a transaction is already active".to_string(),
            ));
        }
        let id = self.next_transaction_id;
        self.next_transaction_id += 1;
        self.history.set_active(Transaction {
            id,
            label: label.unwrap_or_default(),
            records: Vec::new(),
        });
        Ok(id)
    }

    /// Commit the active transaction. An empty transaction is discarded without
    /// a revision bump or an undo entry.
    ///
    /// Returns `(transaction_id, revision)`.
    pub fn transaction_commit(&mut self) -> Result<(u64, u64), Error> {
        let tx = self
            .history
            .take_active()
            .ok_or_else(|| Error::Conflict("no active transaction".to_string()))?;
        let id = tx.id;
        if tx.records.is_empty() {
            return Ok((id, self.document.revision()));
        }
        self.commit(tx)?;
        Ok((id, self.document.revision()))
    }

    /// Roll back the active transaction by replaying its inverses. The document
    /// returns to its pre-transaction state; revision is unchanged. Failure is
    /// atomic: the document is untouched and the transaction stays active.
    ///
    /// Returns the transaction id.
    pub fn transaction_rollback(&mut self) -> Result<u64, Error> {
        let tx = self
            .history
            .take_active()
            .ok_or_else(|| Error::Conflict("no active transaction".to_string()))?;
        let id = tx.id;
        let mut working = self.document.clone();
        if let Err(error) = tx
            .records
            .iter()
            .rev()
            .try_for_each(|record| apply_inverse(&record.inverse, &mut working))
        {
            self.history.set_active(tx);
            return Err(error);
        }
        self.document = working;
        Ok(id)
    }

    /// Undo the most recent transaction (whole-transaction granularity).
    /// Returns the new revision.
    pub fn undo(&mut self) -> Result<u64, Error> {
        if self.history.active().is_some() {
            return Err(Error::Conflict(
                "cannot undo during an active transaction".to_string(),
            ));
        }
        let tx = self
            .history
            .pop_undo()
            .ok_or_else(|| Error::Conflict("nothing to undo".to_string()))?;
        // Apply to a copy (images are Arc/COW) and swap only on success, so a
        // failed inverse cannot leave a half-undone document or lose history.
        let mut working = self.document.clone();
        if let Err(error) = tx
            .records
            .iter()
            .rev()
            .try_for_each(|record| apply_inverse(&record.inverse, &mut working))
        {
            self.history.push_undo(tx);
            return Err(error);
        }
        self.document = working;
        self.last_undo_id = Some(tx.id);
        self.last_redo_id = None;
        self.history.push_redo(tx);
        self.document.bump_revision();
        Ok(self.document.revision())
    }

    /// Redo the most recent undone transaction by re-applying its edits
    /// (regenerating their inverses for the next undo). Returns the new revision.
    pub fn redo(&mut self) -> Result<u64, Error> {
        if self.history.active().is_some() {
            return Err(Error::Conflict(
                "cannot redo during an active transaction".to_string(),
            ));
        }
        let mut tx = self
            .history
            .pop_redo()
            .ok_or_else(|| Error::Conflict("nothing to redo".to_string()))?;
        // Same copy-then-swap rule as undo: a failed edit keeps the document
        // and the redo stack exactly as they were.
        let mut working = self.document.clone();
        let mut records = Vec::with_capacity(tx.records.len());
        for record in &tx.records {
            match record.edit.apply(&mut working) {
                Ok((_, inverse)) => records.push(EditRecord {
                    edit: record.edit.clone(),
                    inverse,
                }),
                Err(error) => {
                    self.history.push_redo(tx);
                    return Err(error);
                }
            }
        }
        self.document = working;
        self.last_redo_id = Some(tx.id);
        self.last_undo_id = None;
        tx.records = records;
        self.history.push_undo(tx);
        self.document.bump_revision();
        Ok(self.document.revision())
    }

    /// Current undo/redo status.
    pub fn history_status(&self) -> HistoryStatus {
        self.history.status()
    }

    /// Snapshot byte budget of the history, for callers that must decide
    /// whether a whole-document snapshot can stay undoable.
    pub fn history_byte_limit(&self) -> usize {
        self.history.max_bytes()
    }

    fn commit(&mut self, tx: Transaction) -> Result<(), Error> {
        self.last_commit_id = Some(tx.id);
        self.last_undo_id = None;
        self.last_redo_id = None;
        self.document.bump_revision();
        self.history.commit(tx);
        Ok(())
    }

    /// Id of the currently open transaction, if any.
    pub fn active_transaction_id(&self) -> Option<u64> {
        self.history.active().map(|transaction| transaction.id)
    }

    /// Id of the transaction created by the last committed dispatch.
    pub fn last_committed_transaction(&self) -> Option<u64> {
        self.last_commit_id
    }

    /// Id of the transaction removed by the last successful undo.
    pub fn last_undone_transaction(&self) -> Option<u64> {
        self.last_undo_id
    }

    /// Id of the transaction re-applied by the last successful redo.
    pub fn last_redone_transaction(&self) -> Option<u64> {
        self.last_redo_id
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use crate::color::Color;
    use crate::palette::Palette;

    fn partial_failure_tx() -> Transaction {
        // Undo walks records in reverse, so the palette inverse applies first
        // and the missing-layer inverse then fails.
        let mut before = Palette::default();
        before.set(0, Color::rgb(7, 7, 7)).unwrap();
        Transaction {
            id: 7,
            label: "bad undo".to_string(),
            records: vec![
                EditRecord {
                    edit: Edit::LayerAdd {
                        id: None,
                        name: None,
                        index: None,
                    },
                    inverse: Inverse::LayerAdded {
                        id: "missing".to_string(),
                    },
                },
                EditRecord {
                    edit: Edit::PaletteSet {
                        index: 0,
                        color: Color::rgb(1, 2, 3),
                    },
                    inverse: Inverse::PaletteSet { before },
                },
            ],
        }
    }

    #[test]
    fn rollback_failure_keeps_document_and_active_transaction() {
        let mut editor = Editor::new(Document::default());
        let hash = editor.document().hash();
        let revision = editor.document().revision();
        editor.history.set_active(partial_failure_tx());

        assert!(matches!(
            editor.transaction_rollback(),
            Err(Error::NotFound(_))
        ));
        assert_eq!(
            editor.document().hash(),
            hash,
            "rollback failure changed the document"
        );
        assert_eq!(editor.document().revision(), revision);
        assert!(
            editor.is_in_transaction(),
            "failed rollback dropped the active transaction"
        );
    }

    #[test]
    fn undo_failure_leaves_document_and_history_untouched() {
        let mut editor = Editor::new(Document::default());
        let hash = editor.document().hash();
        let revision = editor.document().revision();
        editor.history.push_undo(partial_failure_tx());
        let bytes = editor.history_status().bytes;

        assert!(matches!(editor.undo(), Err(Error::NotFound(_))));
        assert_eq!(
            editor.document().hash(),
            hash,
            "undo failure changed the document"
        );
        assert_eq!(editor.document().revision(), revision);
        assert_eq!(
            editor.history_status().undo,
            1,
            "failed undo lost its history"
        );
        assert_eq!(editor.history_status().redo, 0);
        assert_eq!(editor.history_status().bytes, bytes);
    }

    #[test]
    fn redo_failure_leaves_document_and_history_untouched() {
        let mut editor = Editor::new(Document::default());
        let hash = editor.document().hash();
        let revision = editor.document().revision();
        editor.history.push_redo(Transaction {
            id: 8,
            label: "bad redo".to_string(),
            records: vec![
                EditRecord {
                    edit: Edit::PaletteSet {
                        index: 0,
                        color: Color::rgb(1, 2, 3),
                    },
                    inverse: Inverse::Noop,
                },
                EditRecord {
                    edit: Edit::LayerUpdate {
                        id: "missing".to_string(),
                        name: Some("x".to_string()),
                        visible: None,
                        locked: None,
                        opacity: None,
                    },
                    inverse: Inverse::Noop,
                },
            ],
        });
        let bytes = editor.history_status().bytes;

        assert!(matches!(editor.redo(), Err(Error::NotFound(_))));
        assert_eq!(
            editor.document().hash(),
            hash,
            "redo failure changed the document"
        );
        assert_eq!(editor.document().revision(), revision);
        assert_eq!(editor.history_status().undo, 0);
        assert_eq!(
            editor.history_status().redo,
            1,
            "failed redo lost its history"
        );
        assert_eq!(editor.history_status().bytes, bytes);
    }
}
