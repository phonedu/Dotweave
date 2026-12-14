//! Stable project identity .

use pixel_core::{Document, Error, Size2};

#[test]
fn project_id_is_identity_not_content() {
    let mut doc = Document::new(Size2::new(8, 8), "identity").unwrap();
    let before = doc.hash();

    doc.set_project_id(Some("P-abc_123".to_string())).unwrap();
    assert_eq!(doc.project_id(), Some("P-abc_123"));
    assert_eq!(
        doc.hash(),
        before,
        "projectId must not change the content hash"
    );

    doc.set_project_id(None).unwrap();
    assert_eq!(doc.project_id(), None);
    assert_eq!(doc.hash(), before);
}

#[test]
fn renaming_changes_the_hash_and_rejects_blank_names() {
    let mut doc = Document::new(Size2::new(8, 8), "before").unwrap();
    let before = doc.hash();
    doc.set_name("after").unwrap();
    assert_eq!(doc.name(), "after");
    assert_ne!(doc.hash(), before);

    assert!(doc.set_name("   ").is_err());
    assert!(doc.set_name("x".repeat(201)).is_err());
    assert_eq!(doc.name(), "after");
}

#[test]
fn project_id_rejects_unsafe_values_without_applying() {
    let mut doc = Document::new(Size2::new(8, 8), "identity").unwrap();
    doc.set_project_id(Some("good-id".to_string())).unwrap();

    for bad in ["", "../escape", "has space", "a/b", "x".repeat(65).as_str()] {
        assert!(
            matches!(
                doc.set_project_id(Some(bad.to_string())),
                Err(Error::InvalidArgument(_))
            ),
            "{bad:?} should be rejected"
        );
        assert_eq!(doc.project_id(), Some("good-id"));
    }
}
