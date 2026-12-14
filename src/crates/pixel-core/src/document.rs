//! Document, layer, frame, and cel model with documented invariants.
//!
//! Core invariants (see `docs/ARCHITECTURE.md`):
//!
//! - `layers.len <= 32`, `frames.len <= 64`, `palette.colors.len <= 32`
//! - at most one cel per `(layer, frame)` (a missing cel = transparent)
//! - a cel image is at least 1x1 and within [`MAX_CEL_DIM`]; it may be larger
//!   than the canvas, and `offset` places it (both may be any signed value)
//! - layer/frame/cel/tag ids are unique and stable within a document
//! - `revision` increments on transaction commit and on hashed metadata
//!   changes (excluded from the hash)

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use crate::blend::BlendMode;
use crate::color::{Color, ColorMode};
use crate::error::Error;
use crate::geom::{IVec2, Size2};
use crate::image::{Image, MAX_CEL_DIM, MAX_CEL_PIXELS};
use crate::palette::{Palette, MAX_PALETTE_COLORS};
use crate::{CelId, FrameId, LayerId};

/// Default canvas background: opaque white (DOC-02).
pub const DEFAULT_BACKGROUND_COLOR: Color = Color::rgb(255, 255, 255);

/// Maximum number of layers in a document.
/// Maximum number of layers in a document (core).
pub const MAX_LAYERS: usize = 64;
/// Maximum number of frames in a document.
pub const MAX_FRAMES: usize = 64;
/// Minimum canvas edge length.
pub const MIN_CANVAS: u32 = 1;
/// Maximum canvas edge length (Stage 1 performance target).
pub const MAX_CANVAS: u32 = 1024;
/// Maximum nesting depth of layer groups.
pub const MAX_GROUP_DEPTH: usize = 8;
/// Maximum absolute Cel offset in canvas pixels. Keeps renderer coordinate
/// arithmetic well inside i32 while allowing generous off-canvas cels.
pub const MAX_CEL_OFFSET: i32 = 1_000_000;
/// Default canvas edge length.
pub const DEFAULT_CANVAS: u32 = 64;
/// Default frame duration in milliseconds.
pub const DEFAULT_FRAME_DURATION_MS: u32 = 100;
/// Minimum frame duration in milliseconds ( animation).
pub const MIN_FRAME_DURATION_MS: u32 = 1;
/// Maximum frame duration in milliseconds ( animation).
pub const MAX_FRAME_DURATION_MS: u32 = 60_000;
/// Default document name.
pub const DEFAULT_DOCUMENT_NAME: &str = "Untitled";
/// Default first-layer name.
pub const DEFAULT_LAYER_NAME: &str = "Layer 1";
/// Initial revision for a freshly created document.
pub const INITIAL_REVISION: u64 = 1;

/// A pixel layer. `layers` order in [`Document`] is bottom-to-top.
///
/// A layer removed from the flat stack, with its original index.
pub(crate) type RemovedLayer = (usize, Layer);

/// A group is a layer with [`Layer::is_group`] true: it has no cels and only
/// aggregates visibility/opacity for layers whose `group` points at it. Group
/// subtrees are contiguous, with the group row at the top of the block
/// . `color` is an optional UI label index (`0..=7`) persisted per
/// layer/group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layer {
    id: LayerId,
    name: String,
    visible: bool,
    locked: bool,
    opacity: u8,
    color: Option<u8>,
    blend: BlendMode,
    is_group: bool,
    group: Option<LayerId>,
}

impl Layer {
    /// Construct a visible, unlocked, fully opaque layer with a validated id.
    pub fn new(id: impl Into<LayerId>, name: impl Into<String>) -> Result<Self, Error> {
        let id = id.into();
        validate_id(&id)?;
        Ok(Layer {
            id,
            name: name.into(),
            visible: true,
            locked: false,
            opacity: 255,
            color: None,
            blend: BlendMode::Normal,
            is_group: false,
            group: None,
        })
    }

    /// Construct a group node (no cels; aggregates visibility/opacity).
    pub fn new_group(id: impl Into<LayerId>, name: impl Into<String>) -> Result<Self, Error> {
        let mut layer = Layer::new(id, name)?;
        layer.is_group = true;
        Ok(layer)
    }

    /// Layer id.
    pub fn id(&self) -> &LayerId {
        &self.id
    }

    /// Layer name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Visibility (hidden layers are skipped by the compositor).
    pub fn visible(&self) -> bool {
        self.visible
    }

    /// Lock state (locked layers reject edits).
    pub fn locked(&self) -> bool {
        self.locked
    }

    /// Opacity, `0..=255`.
    pub fn opacity(&self) -> u8 {
        self.opacity
    }

    /// Optional color-label index (`0..=7`); `None` renders no label.
    pub fn color(&self) -> Option<u8> {
        self.color
    }

    /// Layer/group blend mode.
    pub fn blend(&self) -> BlendMode {
        self.blend
    }

    /// Whether this layer is a group (no cels; aggregates children).
    pub fn is_group(&self) -> bool {
        self.is_group
    }

    /// Parent group id, or `None` for a top-level layer.
    pub fn group(&self) -> Option<&LayerId> {
        self.group.as_ref()
    }

    /// Builder: override the name.
    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = name.into();
        self
    }

    /// Builder: set the parent group id (validated by `Document::add_layer`).
    pub fn with_group(mut self, group: Option<LayerId>) -> Self {
        self.group = group;
        self
    }

    /// Builder: override visibility.
    pub fn with_visible(mut self, visible: bool) -> Self {
        self.visible = visible;
        self
    }

    /// Builder: override lock state.
    pub fn with_locked(mut self, locked: bool) -> Self {
        self.locked = locked;
        self
    }

    /// Builder: override opacity (any `u8` is in `0..=255`).
    pub fn with_opacity(mut self, opacity: u8) -> Self {
        self.opacity = opacity;
        self
    }

    /// Builder: set the optional color-label index (`0..=7`). Insertion
    /// validates the range; callers should not pass values above 7.
    pub fn with_color(mut self, color: Option<u8>) -> Self {
        self.color = color;
        self
    }

    /// Builder: set the blend mode.
    pub fn with_blend(mut self, blend: BlendMode) -> Self {
        self.blend = blend;
        self
    }
}

/// An animation frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    id: FrameId,
    duration_ms: u32,
}

impl Frame {
    /// Construct a frame with the default duration and a validated id.
    pub fn new(id: impl Into<FrameId>) -> Result<Self, Error> {
        let id = id.into();
        validate_id(&id)?;
        Ok(Frame {
            id,
            duration_ms: DEFAULT_FRAME_DURATION_MS,
        })
    }

    /// Frame id.
    pub fn id(&self) -> &FrameId {
        &self.id
    }

    /// Frame duration in milliseconds.
    pub fn duration_ms(&self) -> u32 {
        self.duration_ms
    }

    /// Builder: override the duration.
    pub fn with_duration_ms(mut self, duration_ms: u32) -> Self {
        self.duration_ms = duration_ms;
        self
    }
}

/// A cel: the pixels of one layer at one frame.
///
/// A linked cel (see [`Cel::link_group`]) stores only a 1×1 placeholder here;
/// its pixels live once in [`Document::links`] and are reached through
/// [`Document::cel_image`]. `offset` stays per-cel, so linked cels can place
/// the shared image differently.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cel {
    id: CelId,
    layer: LayerId,
    frame: FrameId,
    offset: IVec2,
    image: Image,
    link_group: Option<String>,
}

impl Cel {
    /// Construct a cel at offset `(0, 0)` with validated ids.
    pub fn new(
        id: impl Into<CelId>,
        layer: impl Into<LayerId>,
        frame: impl Into<FrameId>,
        image: Image,
    ) -> Result<Self, Error> {
        let id = id.into();
        validate_id(&id)?;
        let layer = layer.into();
        validate_id(&layer)?;
        let frame = frame.into();
        validate_id(&frame)?;
        Ok(Cel {
            id,
            layer,
            frame,
            offset: IVec2::ZERO,
            image,
            link_group: None,
        })
    }

    /// Construct a cel linked to `group`. Its own image is a 1×1 placeholder;
    /// read pixels through [`Document::cel_image`].
    pub fn new_linked(
        id: impl Into<CelId>,
        layer: impl Into<LayerId>,
        frame: impl Into<FrameId>,
        group: impl Into<String>,
    ) -> Result<Self, Error> {
        let group = group.into();
        validate_id(&group)?;
        let mut cel = Cel::new(id, layer, frame, Image::transparent(1, 1)?)?;
        cel.link_group = Some(group);
        Ok(cel)
    }

    /// Cel id.
    pub fn id(&self) -> &CelId {
        &self.id
    }

    /// Owning layer id.
    pub fn layer(&self) -> &LayerId {
        &self.layer
    }

    /// Owning frame id.
    pub fn frame(&self) -> &FrameId {
        &self.frame
    }

    /// Cel offset relative to the canvas; may be any signed value.
    pub fn offset(&self) -> IVec2 {
        self.offset
    }

    /// Cel pixel buffer. Its size is independent of the canvas; `offset`
    /// places it. Cels grow when painted outside (see `CelPaintPixels`).
    ///
    /// For a linked cel this is the 1×1 placeholder, not the shared pixels;
    /// use [`Document::cel_image`] for rendering or inspection.
    pub fn image(&self) -> &Image {
        &self.image
    }

    /// Link group id, or `None` for an independent cel.
    pub fn link_group(&self) -> Option<&str> {
        self.link_group.as_deref()
    }

    /// Builder: override the offset.
    pub fn with_offset(mut self, offset: IVec2) -> Self {
        self.offset = offset;
        self
    }

    /// Override the offset in place (used by the command layer).
    pub(crate) fn set_offset(&mut self, offset: IVec2) {
        self.offset = offset;
    }
}

/// Playback direction of an animation tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagDirection {
    /// Frames `from`..=`to` in document order.
    Forward,
    /// Frames `to`..=`from`.
    Reverse,
    /// Forward then reverse.
    PingPong,
    /// Reverse then forward.
    PingPongReverse,
}

impl TagDirection {
    /// Parse the wire/manifest spelling.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "forward" => Some(Self::Forward),
            "reverse" => Some(Self::Reverse),
            "ping_pong" | "pingpong" => Some(Self::PingPong),
            "ping_pong_reverse" | "pingpong_reverse" => Some(Self::PingPongReverse),
            _ => None,
        }
    }

    /// Stable lowercase spelling written to `.pxproj`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Forward => "forward",
            Self::Reverse => "reverse",
            Self::PingPong => "ping_pong",
            Self::PingPongReverse => "ping_pong_reverse",
        }
    }
}

/// A named animation range between two stable frame ids (inclusive).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tag {
    id: String,
    name: String,
    from: FrameId,
    to: FrameId,
    color: Color,
    direction: TagDirection,
}

impl Tag {
    /// Construct a tag with validated ids and name.
    pub fn new(
        id: impl Into<String>,
        name: impl Into<String>,
        from: impl Into<FrameId>,
        to: impl Into<FrameId>,
        color: Color,
        direction: TagDirection,
    ) -> Result<Self, Error> {
        let id = id.into();
        validate_id(&id)?;
        let name = name.into();
        if name.trim().is_empty() {
            return Err(Error::InvalidArgument(
                "tag name must not be empty".to_string(),
            ));
        }
        if name.len() > 200 {
            return Err(Error::InvalidArgument(
                "tag name must be at most 200 bytes".to_string(),
            ));
        }
        let from = from.into();
        validate_id(&from)?;
        let to = to.into();
        validate_id(&to)?;
        Ok(Tag {
            id,
            name,
            from,
            to,
            color,
            direction,
        })
    }

    /// Tag id.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Display name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// One endpoint of the range (playback direction decides the order).
    pub fn from(&self) -> &FrameId {
        &self.from
    }

    /// Other endpoint of the range.
    pub fn to(&self) -> &FrameId {
        &self.to
    }

    /// Tag color.
    pub fn color(&self) -> Color {
        self.color
    }

    /// Playback direction.
    pub fn direction(&self) -> TagDirection {
        self.direction
    }
}

/// Removed frame plus its cels and tags (original tag positions).
type RemovedFrame = (usize, Frame, Vec<Cel>, Vec<(usize, Tag)>);

/// The root document model. Fields are private; mutation goes through
/// validated methods until the command/transaction layer (command layer) takes over.
///
/// Note: derived `PartialEq` includes the opaque format extras and reserved
/// ids, while [`Document::hash`] deliberately excludes them.
/// Optional author/license metadata carried by the project manifest.
/// It is not pixel content: excluded from the hash and never undoable.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentAuthor {
    pub name: String,
    pub handle: Option<String>,
    pub homepage: Option<String>,
    pub license: Option<String>,
    pub copyright: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    name: String,
    canvas: Size2,
    color_mode: ColorMode,
    layers: Vec<Layer>,
    frames: Vec<Frame>,
    /// Named animation ranges. Endpoints are stable frame ids; deleting a
    /// frame removes the tags that reference it (restored with the undo).
    tags: Vec<Tag>,
    cels: Vec<Cel>,
    /// Shared images for linked cels, keyed by link-group id. Every group has
    /// at least one member: unlink moves the last member's image out, and
    /// layer/frame removal moves emptied groups into the history inverse.
    links: BTreeMap<String, Image>,
    palette: Palette,
    /// Canvas background color shown behind transparent cel pixels. Defaults to
    /// opaque white (DOC-02: new documents are white-backed).
    background_color: Color,
    /// Stable project identity written to `.pxproj` . Identity, not
    /// content: [`Document::hash`] ignores it and it is never an edit command.
    project_id: Option<String>,
    /// Optional author/license metadata (manifest only; not hashed/undoable).
    author: Option<DocumentAuthor>,
    /// Opaque project-format JSON captured by the IO layer when opening a
    /// file, so manifest fields this version does not understand survive a
    /// save. `pixel-core` never interprets it and the canonical hash excludes
    /// it (it is a whole-file snapshot, not just the unknown fields).
    format_extras: Option<String>,
    /// Opaque `palette.json` JSON captured on load, for the same unknown-field
    /// round-trip as `format_extras`. Not interpreted, not hashed.
    palette_extras: Option<String>,
    /// Unrecognized ZIP entries captured on load (meta/, thumbnails/, plugin
    /// assets), keyed by safe relative path. Preserved byte-for-byte; included
    /// in the content hash because losing/replacing them changes the project.
    /// The payload is `Arc`-shared so `Document::clone` (undo/redo snapshots)
    /// does not copy large preserved resources.
    unknown_assets: BTreeMap<String, Arc<Vec<u8>>>,
    /// Ids that existed when the document was loaded. New entities skip them,
    /// so a deleted layer/frame/cel id is never reused and cannot inherit the
    /// deleted entity's preserved unknown fields. Not hashed.
    reserved_ids: BTreeSet<String>,
    revision: u64,
}

impl Document {
    /// Construct an empty document (no layers/frames/cels/palette) with a
    /// validated canvas (`1..=MAX_CANVAS` on each edge).
    pub fn new(canvas: Size2, name: impl Into<String>) -> Result<Self, Error> {
        validate_canvas(canvas)?;
        Ok(Document {
            name: name.into(),
            canvas,
            color_mode: ColorMode::Rgba8,
            layers: Vec::new(),
            frames: Vec::new(),
            tags: Vec::new(),
            cels: Vec::new(),
            links: BTreeMap::new(),
            palette: Palette::empty(),
            background_color: DEFAULT_BACKGROUND_COLOR,
            project_id: None,
            author: None,
            format_extras: None,
            palette_extras: None,
            unknown_assets: BTreeMap::new(),
            reserved_ids: BTreeSet::new(),
            revision: INITIAL_REVISION,
        })
    }

    /// Construct a document with an explicit background color (for imports
    /// that must keep their own transparency).
    pub fn new_with_background(
        canvas: Size2,
        name: impl Into<String>,
        background: Color,
    ) -> Result<Self, Error> {
        let mut doc = Self::new(canvas, name)?;
        doc.background_color = background;
        Ok(doc)
    }

    /// Document name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Rename the document. The name is part of the manifest and the content
    /// hash; this is metadata, not an undoable edit, but it does bump the
    /// revision so revision-keyed caches (hash, dirty/save tracking) refresh.
    pub fn set_name(&mut self, name: impl Into<String>) -> Result<(), Error> {
        let name = name.into();
        if name.trim().is_empty() {
            return Err(Error::InvalidArgument(
                "document name must not be empty".to_string(),
            ));
        }
        if name.len() > 200 {
            return Err(Error::InvalidArgument(
                "document name must be at most 200 bytes".to_string(),
            ));
        }
        if name == self.name {
            return Ok(());
        }
        self.name = name;
        self.bump_revision();
        Ok(())
    }

    /// Canvas size.
    pub fn canvas(&self) -> Size2 {
        self.canvas
    }

    /// Color mode (always `Rgba8` in ).
    pub fn color_mode(&self) -> ColorMode {
        self.color_mode
    }

    /// Layers in bottom-to-top document order.
    pub fn layers(&self) -> &[Layer] {
        &self.layers
    }

    /// Frames in document order.
    pub fn frames(&self) -> &[Frame] {
        &self.frames
    }

    /// Cels in insertion order; use [`Document::cel`] for `(layer, frame)`
    /// lookup.
    pub fn cels(&self) -> &[Cel] {
        &self.cels
    }

    /// Palette.
    pub fn palette(&self) -> &Palette {
        &self.palette
    }

    /// Canvas background color (DOC-02). Not rendered by the CPU exporter,
    /// which keeps alpha; the editor shell draws it behind the canvas.
    pub fn background_color(&self) -> Color {
        self.background_color
    }

    /// Set the canvas background color. Runtime/command path only; produces
    /// no undo step on its own. A change bumps the revision so revision-keyed
    /// caches refresh; a future `Edit::SetBackgroundColor` must still carry an
    /// inverse because calling this directly bypasses undo/redo bookkeeping.
    pub fn set_background_color(&mut self, color: Color) {
        if color == self.background_color {
            return;
        }
        self.background_color = color;
        self.bump_revision();
    }

    /// Set the background while constructing a document from a file. IO only:
    /// opening a saved project starts at [`INITIAL_REVISION`], so loading its
    /// background must not look like an edit to CLI/MCP clients.
    pub fn set_loaded_background_color(&mut self, color: Color) {
        self.background_color = color;
    }

    /// Stable project identity from `.pxproj` (`None` for v1–v4 files).
    pub fn project_id(&self) -> Option<&str> {
        self.project_id.as_deref()
    }

    /// Set or clear the stable project id. `Some` must match
    /// `[A-Za-z0-9_-]{1,64}`; this is identity metadata and does not bump the
    /// revision or enter undo .
    /// Optional author/license metadata (manifest only, not hashed).
    pub fn author(&self) -> Option<&DocumentAuthor> {
        self.author.as_ref()
    }

    /// Replace author metadata without touching revision, history or hash.
    pub fn set_author(&mut self, author: Option<DocumentAuthor>) {
        self.author = author;
    }

    pub fn set_project_id(&mut self, id: Option<String>) -> Result<(), Error> {
        if let Some(id) = &id {
            validate_id(id)?;
        }
        self.project_id = id;
        Ok(())
    }

    /// Current revision (incremented by transaction commit and by hashed
    /// metadata changes such as rename/background).
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Unrecognized ZIP resources preserved across open/save. Included in the
    /// canonical [`Document::hash`] because replacing them changes the project.
    pub fn unknown_assets(&self) -> &BTreeMap<String, Arc<Vec<u8>>> {
        &self.unknown_assets
    }

    /// Replace the preserved unknown ZIP resources (load path).
    pub fn set_unknown_assets(&mut self, assets: BTreeMap<String, Vec<u8>>) {
        self.unknown_assets = assets
            .into_iter()
            .map(|(name, data)| (name, Arc::new(data)))
            .collect();
    }

    /// Opaque project-format JSON captured on load (see the field docs).
    /// `None` for documents that were not loaded from a file. The canonical
    /// [`Document::hash`] excludes it: it is a whole-file snapshot, not just
    /// the unknown fields.
    pub fn format_extras(&self) -> Option<&str> {
        self.format_extras.as_deref()
    }

    /// Set (or clear) the opaque project-format JSON.
    ///
    /// Only the IO layer should call this; it is not an editable property and
    /// produces no undo step.
    pub fn set_format_extras(&mut self, extras: Option<String>) {
        self.format_extras = extras;
    }

    /// Opaque `palette.json` JSON captured on load (see the field docs).
    pub fn palette_extras(&self) -> Option<&str> {
        self.palette_extras.as_deref()
    }

    /// Set (or clear) the opaque `palette.json` JSON. IO layer only.
    pub fn set_palette_extras(&mut self, extras: Option<String>) {
        self.palette_extras = extras;
    }

    /// Mark `id` as used, so new entities never receive it.
    ///
    /// The IO layer reserves every id found on load so that deleting an entity
    /// and adding a new one cannot reuse the id (and inherit preserved unknown
    /// fields). Not an editable property; no undo step.
    pub fn reserve_id(&mut self, id: impl Into<String>) {
        self.reserved_ids.insert(id.into());
    }

    /// Whether `id` is reserved from a previous load.
    pub(crate) fn is_reserved_id(&self, id: &str) -> bool {
        self.reserved_ids.contains(id)
    }

    /// Layer by id, if it exists.
    pub fn layer(&self, id: &str) -> Option<&Layer> {
        self.layers.iter().find(|l| l.id() == id)
    }

    /// Frame by id, if it exists.
    pub fn frame(&self, id: &str) -> Option<&Frame> {
        self.frames.iter().find(|f| f.id() == id)
    }

    /// Cel for `(layer, frame)`, if it exists.
    pub fn cel(&self, layer: &str, frame: &str) -> Option<&Cel> {
        self.cels
            .iter()
            .find(|c| c.layer() == layer && c.frame() == frame)
    }

    /// Add a layer, enforcing the `<= 32` cap and id uniqueness.
    pub fn add_layer(&mut self, layer: Layer) -> Result<(), Error> {
        self.insert_layer(self.layers.len(), layer)
    }

    /// Add a frame, enforcing the `<= 64` cap and id uniqueness.
    pub fn add_frame(&mut self, frame: Frame) -> Result<(), Error> {
        self.insert_frame(self.frames.len(), frame)
    }

    /// Tags in document order.
    pub fn tags(&self) -> &[Tag] {
        &self.tags
    }

    /// Add a tag. Endpoints must name existing frames, the id must be new and
    /// not reserved from a loaded project (undo uses `insert_tag` instead).
    pub fn add_tag(&mut self, tag: Tag) -> Result<(), Error> {
        if self.is_reserved_id(tag.id()) {
            return Err(Error::Conflict(format!(
                "tag id {} was used before",
                tag.id()
            )));
        }
        self.insert_tag(self.tags.len(), tag)
    }

    /// Insert a tag at `index` (used by undo, which must restore a reserved id).
    pub(crate) fn insert_tag(&mut self, index: usize, tag: Tag) -> Result<(), Error> {
        if index > self.tags.len() {
            return Err(Error::OutOfBounds(format!(
                "tag index {index} out of range (len {})",
                self.tags.len()
            )));
        }
        if self.tags.iter().any(|existing| existing.id() == tag.id()) {
            return Err(Error::Conflict(format!(
                "tag id {} already exists",
                tag.id()
            )));
        }
        if self.frame(tag.from()).is_none() {
            return Err(Error::NotFound(format!(
                "tag {} references unknown frame {}",
                tag.id(),
                tag.from()
            )));
        }
        if self.frame(tag.to()).is_none() {
            return Err(Error::NotFound(format!(
                "tag {} references unknown frame {}",
                tag.id(),
                tag.to()
            )));
        }
        self.tags.insert(index, tag);
        Ok(())
    }

    /// Index of a tag by id.
    pub(crate) fn tag_index(&self, id: &str) -> Option<usize> {
        self.tags.iter().position(|tag| tag.id() == id)
    }

    /// Replace a tag in place. The id must not change; endpoints must exist.
    /// Returns the previous tag so the command layer can invert the edit.
    pub(crate) fn replace_tag(&mut self, index: usize, tag: Tag) -> Result<Tag, Error> {
        if index >= self.tags.len() {
            return Err(Error::OutOfBounds(format!(
                "tag index {index} out of range (len {})",
                self.tags.len()
            )));
        }
        if self.tags[index].id() != tag.id() {
            return Err(Error::InvalidArgument(
                "tag id cannot change on update".to_string(),
            ));
        }
        if self.frame(tag.from()).is_none() {
            return Err(Error::NotFound(format!(
                "tag {} references unknown frame {}",
                tag.id(),
                tag.from()
            )));
        }
        if self.frame(tag.to()).is_none() {
            return Err(Error::NotFound(format!(
                "tag {} references unknown frame {}",
                tag.id(),
                tag.to()
            )));
        }
        Ok(std::mem::replace(&mut self.tags[index], tag))
    }

    /// Remove a tag by id.
    pub fn remove_tag(&mut self, id: &str) -> Result<Tag, Error> {
        let index = self
            .tags
            .iter()
            .position(|tag| tag.id() == id)
            .ok_or_else(|| Error::NotFound(format!("tag {id} does not exist")))?;
        Ok(self.tags.remove(index))
    }

    /// Index of a layer by id.
    pub(crate) fn layer_index(&self, id: &str) -> Option<usize> {
        self.layers.iter().position(|l| l.id() == id)
    }

    /// Index of a frame by id.
    pub(crate) fn frame_index(&self, id: &str) -> Option<usize> {
        self.frames.iter().position(|f| f.id() == id)
    }

    /// Insert a layer at `index` (`0` = bottom; `index == len` appends to the
    /// top), enforcing the `<= 32` cap and id uniqueness.
    pub(crate) fn insert_layer(&mut self, index: usize, layer: Layer) -> Result<(), Error> {
        if index > self.layers.len() {
            return Err(Error::OutOfBounds(format!(
                "layer index {} out of range (len {})",
                index,
                self.layers.len()
            )));
        }
        if self.layers.len() >= MAX_LAYERS {
            return Err(Error::InvalidArgument(format!(
                "layer count would exceed {}",
                MAX_LAYERS
            )));
        }
        if self.layers.iter().any(|l| l.id() == layer.id()) {
            return Err(Error::Conflict(format!(
                "layer id {} already exists",
                layer.id()
            )));
        }
        if layer.color().is_some_and(|color| color > 7) {
            return Err(Error::InvalidArgument(
                "layer color must be 0..=7".to_string(),
            ));
        }
        if let Some(group) = layer.group() {
            self.validate_group_parent(layer.id(), group)?;
        }
        self.layers.insert(index, layer);
        // A caller-supplied interior index must not split a group block.
        self.normalize_group_blocks();
        Ok(())
    }

    /// Re-parent a layer under `group` (or to the root when `None`). Used by
    /// the `LayerSetGroup` command; validates existence, group-ness, cycles and
    /// depth, then normalizes the layer stack .
    pub fn set_layer_group(&mut self, id: &str, group: Option<&str>) -> Result<(), Error> {
        self.set_layer_group_deferred(id, group)?;
        self.normalize_group_blocks();
        Ok(())
    }

    /// Load-path variant of [`set_layer_group`]: validate and assign the parent
    /// without normalizing. Call [`normalize_group_blocks`] once after every
    /// link is set, so sibling order follows the file order .
    pub fn set_layer_group_deferred(&mut self, id: &str, group: Option<&str>) -> Result<(), Error> {
        let index = self
            .layer_index(id)
            .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
        if self.layers[index].group().map(String::as_str) == group {
            return Ok(());
        }
        if let Some(group) = group {
            self.validate_group_parent(id, group)?;
            self.layers[index].group = Some(group.to_string());
        } else {
            self.layers[index].group = None;
        }
        Ok(())
    }

    /// Set or clear the optional color-label index (`0..=7`).
    pub fn set_layer_color(&mut self, id: &str, color: Option<u8>) -> Result<(), Error> {
        if color.is_some_and(|color| color > 7) {
            return Err(Error::InvalidArgument(
                "layer color must be 0..=7".to_string(),
            ));
        }
        let index = self
            .layer_index(id)
            .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
        self.layers[index].color = color;
        Ok(())
    }

    /// Set a layer/group blend mode.
    pub fn set_layer_blend(&mut self, id: &str, blend: BlendMode) -> Result<(), Error> {
        let index = self
            .layer_index(id)
            .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
        self.layers[index].blend = blend;
        Ok(())
    }

    /// The flat layer order, bottom-to-top.
    pub fn layer_order(&self) -> Vec<LayerId> {
        self.layers.iter().map(|layer| layer.id().clone()).collect()
    }

    /// Restore an exact layer order (used by undo snapshots). The caller must
    /// pass exactly the current ids; unknown/duplicate ids are rejected before
    /// the document is touched.
    pub(crate) fn set_layer_order(&mut self, order: &[LayerId]) -> Result<(), Error> {
        let len = self.layers.len();
        if order.len() != len {
            return Err(Error::InvalidArgument(format!(
                "layer order has {} ids, document has {len} layers",
                order.len()
            )));
        }
        let mut index_by_id = BTreeMap::new();
        for (index, layer) in self.layers.iter().enumerate() {
            index_by_id.insert(layer.id().as_str(), index);
        }
        let mut used = vec![false; len];
        let mut positions = Vec::with_capacity(len);
        for id in order {
            let position = index_by_id.get(id.as_str()).copied().ok_or_else(|| {
                Error::NotFound(format!("layer {id} does not exist in the snapshot"))
            })?;
            if used[position] {
                return Err(Error::Conflict(format!(
                    "layer {id} appears twice in the snapshot"
                )));
            }
            used[position] = true;
            positions.push(position);
        }
        if used.iter().any(|used| !used) {
            return Err(Error::Conflict(
                "layer order snapshot is not a permutation of the document".to_string(),
            ));
        }
        // Validation passed: build the new stack before replacing anything, so
        // an error path can never lose layers (undo already popped the entry).
        let next: Vec<Layer> = positions
            .iter()
            .map(|&position| self.layers[position].clone())
            .collect();
        self.layers = next;
        Ok(())
    }

    /// Enforce the group-block invariant : every group's subtree is a
    /// contiguous run with the group row at the top (highest index), and a
    /// group's direct children keep their relative order. Root units and
    /// siblings stay in their current array order; a scattered child moves to
    /// its group's block anchor. Idempotent; no layer is dropped.
    pub fn normalize_group_blocks(&mut self) {
        let len = self.layers.len();
        if len == 0 {
            return;
        }
        let mut emitted = vec![false; len];
        let mut visiting = vec![false; len];
        let mut out: Vec<Layer> = Vec::with_capacity(len);

        fn emit(
            index: usize,
            layers: &[Layer],
            emitted: &mut [bool],
            visiting: &mut [bool],
            out: &mut Vec<Layer>,
        ) {
            if emitted[index] || visiting[index] {
                return;
            }
            visiting[index] = true;
            let layer = &layers[index];
            if layer.is_group() {
                for (child_index, child) in layers.iter().enumerate() {
                    if !emitted[child_index]
                        && child.group().is_some_and(|group| group == layer.id())
                    {
                        emit(child_index, layers, emitted, visiting, out);
                    }
                }
                emitted[index] = true;
                out.push(layer.clone());
            } else {
                emitted[index] = true;
                out.push(layer.clone());
            }
            visiting[index] = false;
        }

        for index in 0..len {
            if emitted[index] {
                continue;
            }
            // Only root anchors start a block at the top level; descendants
            // are emitted by their group, wherever the group row sits.
            if self.layers[index].group().is_none() {
                emit(index, &self.layers, &mut emitted, &mut visiting, &mut out);
            }
        }
        // A cycle or dangling parent is rejected at load/command boundaries;
        // if one slips in, keep the remaining layers in original order rather
        // than dropping them.
        for (index, layer) in self.layers.iter().enumerate() {
            if !emitted[index] {
                out.push(layer.clone());
            }
        }
        debug_assert_eq!(out.len(), len, "group normalization dropped a layer");
        self.layers = out;
    }

    /// Effective visibility and opacity after walking group ancestors.
    /// `None` when the layer does not exist.
    pub fn layer_effective(&self, id: &str) -> Option<(bool, u8)> {
        let mut layer = self.layer(id)?;
        let mut visible = layer.visible();
        let mut opacity = u32::from(layer.opacity());
        let mut depth = 0;
        while let Some(group) = layer.group() {
            depth += 1;
            if depth > MAX_GROUP_DEPTH {
                break;
            }
            let Some(parent) = self.layer(group) else {
                break;
            };
            visible = visible && parent.visible();
            opacity = opacity * u32::from(parent.opacity()) / 255;
            layer = parent;
        }
        Some((visible, opacity as u8))
    }

    fn validate_group_parent(&self, child: &str, group: &str) -> Result<(), Error> {
        let parent = self
            .layer(group)
            .ok_or_else(|| Error::NotFound(format!("group {group} does not exist")))?;
        if !parent.is_group() {
            return Err(Error::InvalidArgument(format!(
                "layer {group} is not a group"
            )));
        }
        if group == child {
            return Err(Error::InvalidArgument(
                "a layer cannot be its own group".to_string(),
            ));
        }
        let mut current = parent;
        let mut depth = 1;
        loop {
            if depth > MAX_GROUP_DEPTH {
                return Err(Error::InvalidArgument(format!(
                    "group nesting exceeds {MAX_GROUP_DEPTH}"
                )));
            }
            match current.group() {
                Some(next) => {
                    if next == child {
                        return Err(Error::InvalidArgument(
                            "group parent would create a cycle".to_string(),
                        ));
                    }
                    current = self
                        .layer(next)
                        .ok_or_else(|| Error::NotFound(format!("group {next} does not exist")))?;
                    depth += 1;
                }
                None => break,
            }
        }
        // A group may bring its own subtree along; the deepest descendant must
        // still stay within the limit.
        let nesting = self.max_group_nesting(child);
        if depth + nesting > MAX_GROUP_DEPTH {
            return Err(Error::InvalidArgument(format!(
                "group nesting exceeds {MAX_GROUP_DEPTH}"
            )));
        }
        Ok(())
    }

    /// Longest group chain below `id` (0 when it has no child groups).
    fn max_group_nesting(&self, id: &str) -> usize {
        let mut max = 0;
        for layer in &self.layers {
            if layer.group().is_some_and(|group| group == id) {
                max = max.max(1 + self.max_group_nesting(layer.id()));
            }
        }
        max
    }

    /// Replace the layer at `index` (used to restore snapshots).
    pub(crate) fn set_layer(&mut self, index: usize, layer: Layer) -> Result<(), Error> {
        if index >= self.layers.len() {
            return Err(Error::OutOfBounds(format!(
                "layer index {} out of range (len {})",
                index,
                self.layers.len()
            )));
        }
        if self
            .layers
            .iter()
            .enumerate()
            .any(|(i, l)| i != index && l.id() == layer.id())
        {
            return Err(Error::Conflict(format!(
                "layer id {} already exists",
                layer.id()
            )));
        }
        if layer.color().is_some_and(|color| color > 7) {
            return Err(Error::InvalidArgument(
                "layer color must be 0..=7".to_string(),
            ));
        }
        self.layers[index] = layer;
        Ok(())
    }

    /// Move the layer at `from` to `to` (in the final ordering), then
    /// normalize group blocks. Reordering across a group boundary does not
    /// change the parent; the subtree is pulled back into its block.
    pub(crate) fn move_layer(&mut self, from: usize, to: usize) -> Result<(), Error> {
        if from >= self.layers.len() || to >= self.layers.len() {
            return Err(Error::OutOfBounds(format!(
                "layer reorder {} -> {} out of range (len {})",
                from,
                to,
                self.layers.len()
            )));
        }
        let layer = self.layers.remove(from);
        self.layers.insert(to, layer);
        self.normalize_group_blocks();
        Ok(())
    }

    /// Move the frame at `from` to `to` (in the final ordering).
    pub(crate) fn move_frame(&mut self, from: usize, to: usize) -> Result<(), Error> {
        if from >= self.frames.len() || to >= self.frames.len() {
            return Err(Error::OutOfBounds(format!(
                "frame reorder {} -> {} out of range (len {})",
                from,
                to,
                self.frames.len()
            )));
        }
        let frame = self.frames.remove(from);
        self.frames.insert(to, frame);
        Ok(())
    }

    /// Set a frame's duration, enforcing the `1..=60_000` ms range.
    pub(crate) fn set_frame_duration(&mut self, id: &str, duration_ms: u32) -> Result<(), Error> {
        if !(MIN_FRAME_DURATION_MS..=MAX_FRAME_DURATION_MS).contains(&duration_ms) {
            return Err(Error::InvalidArgument(format!(
                "frame duration {duration_ms} ms out of range ({MIN_FRAME_DURATION_MS}..={MAX_FRAME_DURATION_MS})"
            )));
        }
        let frame = self
            .frames
            .iter_mut()
            .find(|frame| frame.id() == id)
            .ok_or_else(|| Error::NotFound(format!("frame {id} does not exist")))?;
        frame.duration_ms = duration_ms;
        Ok(())
    }

    /// Dissolve a group without touching its descendants: direct children are
    /// re-parented to the group's parent and the group row is removed.
    ///
    /// Returns `(original_index, group, direct_child_ids, order_before)`;
    /// `order_before` is the exact stack captured before the change, for undo.
    /// Non-groups and the only-layer case are rejected (the latter would leave
    /// an empty document).
    pub(crate) fn detach_group(
        &mut self,
        id: &str,
    ) -> Result<(usize, Layer, Vec<LayerId>, Vec<LayerId>), Error> {
        let index = self
            .layer_index(id)
            .ok_or_else(|| Error::NotFound(format!("layer {id} does not exist")))?;
        let group = self.layers[index].clone();
        if !group.is_group() {
            return Err(Error::InvalidArgument(format!("layer {id} is not a group")));
        }
        if self.layers.len() == 1 {
            return Err(Error::InvalidArgument(
                "cannot ungroup the only layer".to_string(),
            ));
        }
        let parent = group.group().cloned();
        let children: Vec<LayerId> = self
            .layers
            .iter()
            .filter(|layer| layer.group().is_some_and(|group| group == id))
            .map(|layer| layer.id().clone())
            .collect();
        let order = self.layer_order();
        self.layers.remove(index);
        for child in &children {
            if let Some(child_index) = self.layer_index(child) {
                self.layers[child_index].group = parent.clone();
            }
        }
        self.normalize_group_blocks();
        Ok((index, group, children, order))
    }

    /// Remove the layer with `id` and, for a group, every descendant layer and
    /// their cels. Returns the removed `(original_index, layer)` pairs sorted by
    /// index, plus the removed cels. The `>= 1 layer` rule is a command-level
    /// policy and is *not* enforced here.
    pub(crate) fn remove_layer(
        &mut self,
        id: &str,
    ) -> Result<(Vec<RemovedLayer>, Vec<Cel>), Error> {
        if self.layer_index(id).is_none() {
            return Err(Error::NotFound(format!("layer {} does not exist", id)));
        }
        let mut ids = vec![id.to_string()];
        let mut cursor = 0;
        while cursor < ids.len() {
            let parent = ids[cursor].clone();
            for layer in &self.layers {
                if layer.group().is_some_and(|group| group == &parent) {
                    ids.push(layer.id().clone());
                }
            }
            cursor += 1;
        }

        let mut indices: Vec<usize> = ids
            .iter()
            .filter_map(|layer_id| self.layer_index(layer_id))
            .collect();
        indices.sort_unstable_by(|a, b| b.cmp(a));
        let mut removed_layers: Vec<(usize, Layer)> = indices
            .into_iter()
            .map(|index| (index, self.layers.remove(index)))
            .collect();
        removed_layers.sort_by_key(|(index, _)| *index);

        let mut removed_cels = Vec::new();
        self.cels.retain(|cel| {
            if ids.iter().any(|layer_id| layer_id == cel.layer()) {
                removed_cels.push(cel.clone());
                false
            } else {
                true
            }
        });
        Ok((removed_layers, removed_cels))
    }

    /// Insert a frame at `index` (`index == len` appends), enforcing the
    /// `<= 64` cap and id uniqueness.
    pub(crate) fn insert_frame(&mut self, index: usize, frame: Frame) -> Result<(), Error> {
        if !(MIN_FRAME_DURATION_MS..=MAX_FRAME_DURATION_MS).contains(&frame.duration_ms()) {
            return Err(Error::InvalidArgument(format!(
                "frame duration {} ms out of range ({MIN_FRAME_DURATION_MS}..={MAX_FRAME_DURATION_MS})",
                frame.duration_ms()
            )));
        }
        if index > self.frames.len() {
            return Err(Error::OutOfBounds(format!(
                "frame index {} out of range (len {})",
                index,
                self.frames.len()
            )));
        }
        if self.frames.len() >= MAX_FRAMES {
            return Err(Error::InvalidArgument(format!(
                "frame count would exceed {}",
                MAX_FRAMES
            )));
        }
        if self.frames.iter().any(|f| f.id() == frame.id()) {
            return Err(Error::Conflict(format!(
                "frame id {} already exists",
                frame.id()
            )));
        }
        self.frames.insert(index, frame);
        Ok(())
    }

    /// Remove the frame with `id`, its cels, and every tag referencing it.
    /// Returns `(original_index, frame, removed_cels, removed_tags)`; the
    /// `>= 1 frame` rule is a command-level policy and is *not* enforced here.
    pub(crate) fn remove_frame(&mut self, id: &str) -> Result<RemovedFrame, Error> {
        let index = self
            .frame_index(id)
            .ok_or_else(|| Error::NotFound(format!("frame {} does not exist", id)))?;
        let frame = self.frames.remove(index);
        let mut removed_cels = Vec::new();
        self.cels.retain(|c| {
            if c.frame() == id {
                removed_cels.push(c.clone());
                false
            } else {
                true
            }
        });
        let mut removed_tags = Vec::new();
        let mut kept_tags = Vec::with_capacity(self.tags.len());
        for (tag_index, tag) in self.tags.drain(..).enumerate() {
            if tag.from() == id || tag.to() == id {
                removed_tags.push((tag_index, tag));
            } else {
                kept_tags.push(tag);
            }
        }
        self.tags = kept_tags;
        Ok((index, frame, removed_cels, removed_tags))
    }

    /// Remove the cel for `(layer, frame)`, if present.
    pub(crate) fn remove_cel(&mut self, layer: &str, frame: &str) -> Option<Cel> {
        let pos = self
            .cels
            .iter()
            .position(|c| c.layer() == layer && c.frame() == frame)?;
        Some(self.cels.remove(pos))
    }

    /// Mutable cel lookup for `(layer, frame)`.
    pub(crate) fn cel_mut(&mut self, layer: &str, frame: &str) -> Option<&mut Cel> {
        self.cels
            .iter_mut()
            .find(|c| c.layer() == layer && c.frame() == frame)
    }

    /// Index of a cel by `(layer, frame)`.
    pub(crate) fn cel_index(&self, layer: &str, frame: &str) -> Option<usize> {
        self.cels
            .iter()
            .position(|c| c.layer() == layer && c.frame() == frame)
    }

    /// Pixels to render for `(layer, frame)`: the shared image when linked.
    pub fn cel_image(&self, layer: &str, frame: &str) -> Option<&Image> {
        let cel = self.cel(layer, frame)?;
        match cel.link_group() {
            Some(group) => self.links.get(group),
            None => Some(cel.image()),
        }
    }

    /// Mutable pixels for `(layer, frame)`, resolving link groups.
    pub(crate) fn cel_image_mut(&mut self, layer: &str, frame: &str) -> Option<&mut Image> {
        let (index, group) = {
            let index = self.cel_index(layer, frame)?;
            (index, self.cels[index].link_group.clone())
        };
        match group {
            Some(group) => self.links.get_mut(&group),
            None => self.cels.get_mut(index).map(|cel| &mut cel.image),
        }
    }

    /// Replace the pixels of `(layer, frame)`; linked cels replace the shared
    /// group image, so every member changes together.
    pub(crate) fn set_cel_image(
        &mut self,
        layer: &str,
        frame: &str,
        image: Image,
    ) -> Result<(), Error> {
        validate_cel_image(&image)?;
        let (index, group) = {
            let index = self
                .cel_index(layer, frame)
                .ok_or_else(|| Error::Internal(format!("cel ({layer}, {frame}) missing")))?;
            (index, self.cels[index].link_group.clone())
        };
        match group {
            Some(group) => {
                self.links.insert(group, image);
            }
            None => self.cels[index].image = image,
        }
        Ok(())
    }

    /// Link-group ids currently known (including empty groups).
    pub(crate) fn link_group_ids(&self) -> Vec<String> {
        self.links.keys().cloned().collect()
    }

    /// Remove link groups with no member cels and return their images. The
    /// caller stores them in the removal inverse, so undo can restore the
    /// groups and history eviction can free the pixels.
    pub(crate) fn prune_empty_link_groups(&mut self) -> BTreeMap<String, Image> {
        let used: BTreeSet<String> = self
            .cels
            .iter()
            .filter_map(|cel| cel.link_group().map(str::to_string))
            .collect();
        let empty: Vec<String> = self
            .links
            .keys()
            .filter(|group| !used.contains(group.as_str()))
            .cloned()
            .collect();
        empty
            .into_iter()
            .filter_map(|group| self.links.remove(&group).map(|image| (group, image)))
            .collect()
    }

    /// Register a shared image for `group` (load path; the group must not
    /// already exist).
    pub fn add_link_group(&mut self, group: String, image: Image) -> Result<(), Error> {
        validate_id(&group)?;
        validate_cel_image(&image)?;
        if self.links.contains_key(&group) {
            return Err(Error::Conflict(format!(
                "link group {group} already exists"
            )));
        }
        self.links.insert(group, image);
        Ok(())
    }

    /// Move an independent `target` cel's image into a new link group and mark
    /// it linked. The group id comes from the command layer.
    pub(crate) fn start_link_group(
        &mut self,
        target_index: usize,
        group: String,
    ) -> Result<(), Error> {
        let cel = self
            .cels
            .get_mut(target_index)
            .ok_or_else(|| Error::Internal("link target cel missing".to_string()))?;
        if cel.link_group.is_some() {
            return Err(Error::Internal(
                "link target is already in a group".to_string(),
            ));
        }
        let image = std::mem::replace(&mut cel.image, Image::transparent(1, 1)?);
        cel.link_group = Some(group.clone());
        self.links.insert(group, image);
        Ok(())
    }

    /// Discard `index`'s own image and join an existing link group. The caller
    /// keeps the discarded cel in the command inverse.
    pub(crate) fn join_link_group(&mut self, index: usize, group: &str) -> Result<(), Error> {
        if !self.links.contains_key(group) {
            return Err(Error::NotFound(format!(
                "link group {group} does not exist"
            )));
        }
        let layer = self
            .cels
            .get(index)
            .ok_or_else(|| Error::Internal("link source cel missing".to_string()))?
            .layer()
            .clone();
        if self
            .cels
            .iter()
            .any(|cel| cel.link_group() == Some(group) && cel.layer() != &layer)
        {
            return Err(Error::InvalidArgument(
                "linked cels must share one layer".to_string(),
            ));
        }
        let cel = &mut self.cels[index];
        cel.image = Image::transparent(1, 1)?;
        cel.link_group = Some(group.to_string());
        Ok(())
    }

    /// Give `index` its own copy of the shared image and clear the link.
    /// Returns `true` when it was the group's last member and the group was
    /// removed (the image was moved, not copied).
    pub(crate) fn unlink_cel(&mut self, index: usize) -> Result<bool, Error> {
        let Some(group) = self.cels[index].link_group.clone() else {
            return Ok(false);
        };
        let members = self
            .cels
            .iter()
            .filter(|cel| cel.link_group() == Some(group.as_str()))
            .count();
        let removed = if members <= 1 {
            let image = self
                .links
                .remove(&group)
                .ok_or_else(|| Error::Internal(format!("link group {group} missing")))?;
            self.cels[index].image = image;
            true
        } else {
            let image = self
                .links
                .get(&group)
                .ok_or_else(|| Error::Internal(format!("link group {group} missing")))?
                .clone();
            self.cels[index].image = image;
            false
        };
        self.cels[index].link_group = None;
        Ok(removed)
    }

    /// Undo of a newly-created link: move the group image into `target` and
    /// unlink it. Every other member must already have been restored.
    pub(crate) fn dissolve_link_group(
        &mut self,
        group: &str,
        target_layer: &str,
        target_frame: &str,
    ) -> Result<(), Error> {
        let image = self
            .links
            .remove(group)
            .ok_or_else(|| Error::Internal(format!("link group {group} missing")))?;
        let index = self
            .cel_index(target_layer, target_frame)
            .ok_or_else(|| Error::Internal("link target cel missing on revert".to_string()))?;
        let members = self
            .cels
            .iter()
            .filter(|cel| cel.link_group() == Some(group))
            .count();
        if members != 1 || self.cels[index].link_group() != Some(group) {
            return Err(Error::Internal(
                "link group still has other members on revert".to_string(),
            ));
        }
        self.cels[index].image = image;
        self.cels[index].link_group = None;
        Ok(())
    }

    /// Undo of an unlink: restore `before` and, when the group was removed,
    /// move the copied image back into the group map.
    pub(crate) fn restore_unlink(
        &mut self,
        index: usize,
        before: Cel,
        group_removed: bool,
    ) -> Result<(), Error> {
        if group_removed {
            let group = before
                .link_group()
                .ok_or_else(|| Error::Internal("unlink inverse lost its group".to_string()))?
                .to_string();
            let image = std::mem::replace(&mut self.cels[index].image, Image::transparent(1, 1)?);
            self.links.insert(group, image);
        }
        self.cels[index] = before;
        Ok(())
    }

    /// Replace the cel at `index` (used to restore command snapshots).
    pub(crate) fn set_cel(&mut self, index: usize, cel: Cel) -> Result<(), Error> {
        if index >= self.cels.len() {
            return Err(Error::OutOfBounds(format!(
                "cel index {index} out of range (len {})",
                self.cels.len()
            )));
        }
        self.cels[index] = cel;
        Ok(())
    }

    /// Shift every member of `(layer, frame)`'s link group by `delta`. Used
    /// when a shared image grows: the image has one origin, so all members
    /// must move with it to keep their artwork in place.
    pub(crate) fn shift_link_group_offsets(
        &mut self,
        layer: &str,
        frame: &str,
        delta: IVec2,
    ) -> Result<(), Error> {
        let Some(group) = self
            .cel(layer, frame)
            .and_then(|cel| cel.link_group().map(str::to_string))
        else {
            return Ok(());
        };
        if delta == IVec2::ZERO {
            return Ok(());
        }
        for cel in &mut self.cels {
            if cel.link_group() == Some(group.as_str()) {
                cel.offset = IVec2::new(cel.offset.x + delta.x, cel.offset.y + delta.y);
            }
        }
        Ok(())
    }

    /// Mutable palette access (used by the command layer).
    pub(crate) fn palette_mut(&mut self) -> &mut Palette {
        &mut self.palette
    }

    /// Add a cel, enforcing: parent layer/frame exist, at most one cel per
    /// `(layer, frame)`, and cel image size == canvas size.
    pub fn add_cel(&mut self, cel: Cel) -> Result<(), Error> {
        let Some(layer) = self.layer(cel.layer()) else {
            return Err(Error::NotFound(format!(
                "layer {} does not exist",
                cel.layer()
            )));
        };
        if layer.is_group() {
            return Err(Error::InvalidArgument(format!(
                "layer {} is a group and cannot hold cels",
                cel.layer()
            )));
        }
        if self.frame(cel.frame()).is_none() {
            return Err(Error::NotFound(format!(
                "frame {} does not exist",
                cel.frame()
            )));
        }
        validate_cel_offset(cel.offset())?;
        if self
            .cels
            .iter()
            .any(|c| c.layer() == cel.layer() && c.frame() == cel.frame())
        {
            return Err(Error::Conflict(format!(
                "cel for (layer {}, frame {}) already exists",
                cel.layer(),
                cel.frame()
            )));
        }
        if self.cels.iter().any(|c| c.id() == cel.id()) {
            return Err(Error::Conflict(format!("duplicate cel id {}", cel.id())));
        }
        if let Some(group) = cel.link_group() {
            if !self.links.contains_key(group) {
                return Err(Error::NotFound(format!(
                    "link group {group} does not exist"
                )));
            }
            if self
                .cels
                .iter()
                .any(|other| other.link_group() == Some(group) && other.layer() != cel.layer())
            {
                return Err(Error::InvalidArgument(
                    "linked cels must share one layer".to_string(),
                ));
            }
        } else {
            validate_cel_image(cel.image())?;
        }
        self.cels.push(cel);
        Ok(())
    }

    /// Replace the palette (re-validates the `<= 32` cap).
    pub fn set_palette(&mut self, palette: Palette) -> Result<(), Error> {
        if palette.colors().len() > MAX_PALETTE_COLORS {
            return Err(Error::InvalidArgument(format!(
                "palette has {} colors, max {}",
                palette.colors().len(),
                MAX_PALETTE_COLORS
            )));
        }
        self.palette = palette;
        Ok(())
    }

    /// Increment the revision. The command/transaction layer calls this on
    /// commit, and metadata setters call it when their hashed value changes;
    /// the revision itself is excluded from the document hash.
    pub fn bump_revision(&mut self) {
        self.revision += 1;
    }

    /// Replace the document with a pre-command snapshot while keeping the
    /// current revision counter (undo/redo bump it afterwards, so revisions
    /// stay unique and hash caches cannot collide).
    pub(crate) fn restore_snapshot(&mut self, mut before: Document) {
        // Background is document metadata outside undo ;
        // a canvas inverse must not roll it back.
        before.background_color = self.background_color;
        before.author = self.author.clone();
        before.revision = self.revision;
        *self = before;
    }

    /// Change the canvas size. Only the crop command uses this today; callers
    /// must already have cropped every cel into the new coordinate space.
    pub(crate) fn set_canvas(&mut self, canvas: Size2) -> Result<(), Error> {
        validate_canvas(canvas)?;
        self.canvas = canvas;
        Ok(())
    }

    /// Rough byte size of the document's mutable payloads, for history budgets.
    pub fn estimated_bytes(&self) -> usize {
        let cels: usize = self
            .cels
            .iter()
            .filter(|cel| cel.link_group().is_none())
            .map(|cel| cel.image().data().len())
            .sum();
        let links: usize = self.links.values().map(|image| image.data().len()).sum();
        let assets: usize = self.unknown_assets.values().map(|bytes| bytes.len()).sum();
        let metadata = self.name.len()
            + self.format_extras.as_ref().map_or(0, String::len)
            + self.palette_extras.as_ref().map_or(0, String::len)
            + self.layers.len() * 128
            + self.frames.len() * 64
            + self.cels.len() * 96;
        cels + links + assets + metadata
    }

    /// Canonical SHA-256 hash of the document (see [`crate::hash`]).
    pub fn hash(&self) -> String {
        crate::hash::hash_document(self)
    }
}

impl Default for Document {
    /// Default document: 64×64 canvas, one layer, one frame, one transparent
    /// cel, and the default 16-color palette. Infallible by construction.
    fn default() -> Self {
        let canvas = Size2::new(DEFAULT_CANVAS, DEFAULT_CANVAS);
        Document {
            name: DEFAULT_DOCUMENT_NAME.to_string(),
            canvas,
            color_mode: ColorMode::Rgba8,
            layers: vec![Layer {
                id: "L1".to_string(),
                name: DEFAULT_LAYER_NAME.to_string(),
                visible: true,
                locked: false,
                opacity: 255,
                color: None,
                blend: BlendMode::Normal,
                is_group: false,
                group: None,
            }],
            frames: vec![Frame {
                id: "F0".to_string(),
                duration_ms: DEFAULT_FRAME_DURATION_MS,
            }],
            tags: Vec::new(),
            cels: vec![Cel {
                id: "C0".to_string(),
                layer: "L1".to_string(),
                frame: "F0".to_string(),
                offset: IVec2::ZERO,
                image: Image::new_unchecked(DEFAULT_CANVAS, DEFAULT_CANVAS, vec![0; 64 * 64 * 4]),
                link_group: None,
            }],
            links: BTreeMap::new(),
            palette: Palette::default(),
            background_color: DEFAULT_BACKGROUND_COLOR,
            project_id: None,
            author: None,
            format_extras: None,
            palette_extras: None,
            unknown_assets: BTreeMap::new(),
            reserved_ids: BTreeSet::new(),
            revision: INITIAL_REVISION,
        }
    }
}

pub(crate) fn validate_cel_offset(offset: IVec2) -> Result<(), Error> {
    if i64::from(offset.x).abs() > i64::from(MAX_CEL_OFFSET)
        || i64::from(offset.y).abs() > i64::from(MAX_CEL_OFFSET)
    {
        return Err(Error::InvalidArgument(format!(
            "cel offset ({}, {}) exceeds +/-{MAX_CEL_OFFSET}",
            offset.x, offset.y
        )));
    }
    Ok(())
}

pub(crate) fn validate_canvas(canvas: Size2) -> Result<(), Error> {
    if canvas.width < MIN_CANVAS
        || canvas.height < MIN_CANVAS
        || canvas.width > MAX_CANVAS
        || canvas.height > MAX_CANVAS
    {
        return Err(Error::InvalidArgument(format!(
            "canvas {}x{} outside {}-{}",
            canvas.width, canvas.height, MIN_CANVAS, MAX_CANVAS
        )));
    }
    Ok(())
}

const MAX_ID_LEN: usize = 64;

fn validate_id(id: &str) -> Result<(), Error> {
    if id.is_empty() {
        return Err(Error::InvalidArgument("id must not be empty".to_string()));
    }
    if id.len() > MAX_ID_LEN {
        return Err(Error::InvalidArgument(format!(
            "id must be at most {MAX_ID_LEN} bytes"
        )));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(Error::InvalidArgument(format!(
            "id '{id}' must match [A-Za-z0-9_-]{{1,{MAX_ID_LEN}}}"
        )));
    }
    Ok(())
}

/// Shared pixel-buffer limits (independent of where the image is stored).
fn validate_cel_image(image: &Image) -> Result<(), Error> {
    if image.width() == 0 || image.height() == 0 {
        return Err(Error::InvalidArgument(
            "cel image must be at least 1x1".to_string(),
        ));
    }
    if image.width() > MAX_CEL_DIM
        || image.height() > MAX_CEL_DIM
        || image.width().saturating_mul(image.height()) > MAX_CEL_PIXELS
    {
        return Err(Error::OutOfBounds(format!(
            "cel image {}x{} exceeds the {MAX_CEL_DIM}px / {MAX_CEL_PIXELS}px limit",
            image.width(),
            image.height()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;
    use crate::color::Color;

    #[test]
    fn author_metadata_is_not_hashed_and_survives_restore_snapshot() {
        let mut doc = Document::new(Size2::new(8, 8), "author").unwrap();
        let before = doc.clone();
        let hash = doc.hash();
        doc.set_author(Some(DocumentAuthor {
            name: "Ada".to_string(),
            handle: Some("@ada".to_string()),
            ..DocumentAuthor::default()
        }));
        assert_eq!(doc.hash(), hash);
        doc.restore_snapshot(before);
        assert_eq!(doc.author().unwrap().name, "Ada");
        assert_eq!(doc.author().unwrap().handle.as_deref(), Some("@ada"));
    }

    #[test]
    fn background_color_defaults_to_white_and_is_hashed() {
        let mut doc = Document::new(Size2::new(8, 8), "bg").unwrap();
        assert_eq!(doc.background_color(), DEFAULT_BACKGROUND_COLOR);
        assert_eq!(doc.background_color(), Color::rgb(255, 255, 255));

        let revision = doc.revision();
        let before = doc.hash();
        doc.set_background_color(Color::rgb(1, 2, 3));
        assert_eq!(doc.background_color(), Color::rgba(1, 2, 3, 255));
        assert_ne!(
            doc.hash(),
            before,
            "background is part of the document state"
        );
        assert_eq!(
            doc.revision(),
            revision + 1,
            "a background change must be visible to revision-based caches"
        );

        // Re-applying the same color is not a content change.
        doc.set_background_color(Color::rgb(1, 2, 3));
        assert_eq!(doc.revision(), revision + 1);
    }

    #[test]
    fn rename_bumps_revision_and_content_hash_once() {
        let mut doc = Document::new(Size2::new(8, 8), "before").unwrap();
        let revision = doc.revision();
        let before = doc.hash();

        doc.set_name("after").unwrap();
        assert_eq!(doc.name(), "after");
        assert_ne!(doc.hash(), before, "name is part of the content hash");
        assert_eq!(
            doc.revision(),
            revision + 1,
            "a rename must be visible to revision-based caches"
        );

        // Same name again: no revision churn.
        doc.set_name("after").unwrap();
        assert_eq!(doc.revision(), revision + 1);

        // Invalid names are rejected before anything changes.
        assert!(doc.set_name("  ").is_err());
        assert_eq!(doc.name(), "after");
        assert_eq!(doc.revision(), revision + 1);
    }

    #[test]
    fn default_document_meets_spec() {
        let doc = Document::default();
        assert_eq!(doc.canvas(), Size2::new(64, 64));
        assert_eq!(doc.name(), "Untitled");
        assert_eq!(doc.color_mode(), ColorMode::Rgba8);
        assert_eq!(doc.layers().len(), 1);
        assert_eq!(doc.frames().len(), 1);
        assert_eq!(doc.cels().len(), 1);
        assert_eq!(doc.palette().len(), 16);
        assert_eq!(doc.revision(), 1);

        assert_eq!(doc.layers()[0].id(), "L1");
        assert_eq!(doc.layers()[0].opacity(), 255);
        assert!(doc.layers()[0].visible());
        assert!(!doc.layers()[0].locked());
        assert_eq!(doc.frames()[0].id(), "F0");
        assert_eq!(doc.frames()[0].duration_ms(), 100);

        let cel = &doc.cels()[0];
        assert_eq!(cel.id(), "C0");
        assert_eq!(cel.layer(), "L1");
        assert_eq!(cel.frame(), "F0");
        assert_eq!(cel.offset(), IVec2::ZERO);
        assert_eq!(cel.image().width(), 64);
        assert_eq!(cel.image().height(), 64);
    }

    #[test]
    fn canvas_bounds_are_enforced() {
        assert!(Document::new(Size2::new(0, 64), "x").is_err());
        assert!(Document::new(Size2::new(64, 0), "x").is_err());
        assert!(matches!(
            Document::new(Size2::new(MAX_CANVAS + 1, 64), "x"),
            Err(Error::InvalidArgument(_))
        ));
        assert!(Document::new(Size2::new(1, 1), "x").is_ok());
        assert!(Document::new(Size2::new(MAX_CANVAS, MAX_CANVAS), "x").is_ok());
    }

    #[test]
    fn ids_must_be_unique_and_nonempty() {
        assert!(matches!(
            Layer::new("", "x"),
            Err(Error::InvalidArgument(_))
        ));

        let mut doc = Document::default();
        let dup = Layer::new("L1", "dup").unwrap();
        assert!(matches!(doc.add_layer(dup), Err(Error::Conflict(_))));

        let mut doc = Document::default();
        let dup = Frame::new("F0").unwrap();
        assert!(matches!(doc.add_frame(dup), Err(Error::Conflict(_))));
    }

    #[test]
    fn layer_cap_is_enforced() {
        let mut doc = Document::default(); // already has "L1"
        for i in 2..=MAX_LAYERS {
            let layer = Layer::new(format!("L{i}"), "x").unwrap();
            doc.add_layer(layer).unwrap();
        }
        assert_eq!(doc.layers().len(), MAX_LAYERS);
        let overflow = Layer::new(format!("L{}", MAX_LAYERS + 1), "x").unwrap();
        assert!(matches!(
            doc.add_layer(overflow),
            Err(Error::InvalidArgument(_))
        ));
    }

    #[test]
    fn frame_cap_is_enforced() {
        let mut doc = Document::default(); // already has "F0"
        for i in 1..=63 {
            let frame = Frame::new(format!("F{i}")).unwrap();
            doc.add_frame(frame).unwrap();
        }
        assert_eq!(doc.frames().len(), 64);
        let overflow = Frame::new("F64").unwrap();
        assert!(matches!(
            doc.add_frame(overflow),
            Err(Error::InvalidArgument(_))
        ));
    }

    #[test]
    fn cel_invariants_are_enforced() {
        // duplicate (layer, frame)
        let mut doc = Document::default();
        let img = Image::transparent(64, 64).unwrap();
        let dup = Cel::new("C_dup", "L1", "F0", img).unwrap();
        assert!(matches!(doc.add_cel(dup), Err(Error::Conflict(_))));

        // a cel image may differ from the canvas (cels grow/shrink), but must
        // stay within the limits and be non-empty
        let mut doc = Document::default();
        doc.add_frame(Frame::new("F1").unwrap()).unwrap();
        let small = Image::transparent(63, 64).unwrap();
        let cel = Cel::new("C_small", "L1", "F1", small).unwrap();
        assert!(doc.add_cel(cel).is_ok());

        let mut doc = Document::default();
        doc.add_frame(Frame::new("F1").unwrap()).unwrap();
        let empty = Image::transparent(0, 1).unwrap();
        let cel = Cel::new("C_empty", "L1", "F1", empty).unwrap();
        assert!(matches!(doc.add_cel(cel), Err(Error::InvalidArgument(_))));

        let mut doc = Document::default();
        doc.add_frame(Frame::new("F1").unwrap()).unwrap();
        let huge = Image::transparent(super::MAX_CEL_DIM + 1, 1).unwrap();
        let cel = Cel::new("C_huge", "L1", "F1", huge).unwrap();
        assert!(matches!(doc.add_cel(cel), Err(Error::OutOfBounds(_))));

        // unknown parent layer/frame
        let mut doc = Document::default();
        let img = Image::transparent(64, 64).unwrap();
        let cel = Cel::new("C_unknown", "L9", "F0", img).unwrap();
        assert!(matches!(doc.add_cel(cel), Err(Error::NotFound(_))));
    }

    #[test]
    fn cel_lookup_by_layer_and_frame() {
        let doc = Document::default();
        assert_eq!(doc.cel("L1", "F0").map(|c| c.id().as_str()), Some("C0"));
        assert!(doc.cel("L1", "F9").is_none());
        assert!(doc.cel("L9", "F0").is_none());
    }

    #[test]
    fn hash_is_stable_across_revision_changes() {
        let mut doc = Document::default();
        let before = doc.hash();
        doc.bump_revision();
        doc.bump_revision();
        assert_eq!(doc.hash(), before);
    }

    #[test]
    fn hash_is_sensitive_to_pixels() {
        let a = doc_with_cel_pixel(Color::rgba(255, 0, 0, 255));
        let b = doc_with_cel_pixel(Color::rgba(0, 0, 255, 255));
        assert_ne!(a.hash(), b.hash());
    }

    #[test]
    fn hash_is_sensitive_to_layer_order() {
        let d1 = doc_with_two_layers(["L1", "L2"]);
        let d2 = doc_with_two_layers(["L2", "L1"]);
        assert_ne!(d1.hash(), d2.hash());
    }

    #[test]
    fn format_extras_do_not_change_the_content_hash() {
        // The extras slot is a whole-file snapshot; hashing it would make the
        // hash depend on old known fields. It is preserved, not identity.
        let mut doc = Document::default();
        let before = doc.hash();
        doc.set_format_extras(Some(r#"{"futureField":1}"#.to_string()));
        doc.set_palette_extras(Some(r#"{"futurePaletteField":1}"#.to_string()));
        assert_eq!(doc.hash(), before);
        doc.set_format_extras(None);
        doc.set_palette_extras(None);
        assert_eq!(doc.hash(), before);
    }

    #[test]
    fn hash_is_deterministic() {
        let a = Document::default();
        let b = Document::default();
        assert_eq!(a.hash(), b.hash());
        assert_eq!(a.hash().len(), 64); // SHA-256 hex
    }

    fn doc_with_cel_pixel(color: Color) -> Document {
        let canvas = Size2::new(4, 4);
        let mut doc = Document::new(canvas, "pixel").unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        doc.add_layer(Layer::new("L1", "L").unwrap()).unwrap();
        let mut img = Image::transparent(4, 4).unwrap();
        img.set_pixel(0, 0, color).unwrap();
        doc.add_cel(Cel::new("C0", "L1", "F0", img).unwrap())
            .unwrap();
        doc
    }

    fn doc_with_two_layers(order: [&str; 2]) -> Document {
        let canvas = Size2::new(4, 4);
        let mut doc = Document::new(canvas, "order").unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        for id in order {
            let layer = Layer::new(id, format!("Layer {id}")).unwrap();
            doc.add_layer(layer).unwrap();
        }
        for id in order {
            let image = Image::transparent(4, 4).unwrap();
            let cel = Cel::new(format!("C_{id}"), id, "F0", image).unwrap();
            doc.add_cel(cel).unwrap();
        }
        doc
    }

    #[test]
    fn valid_ids_are_accepted() {
        for id in ["L1", "F0", "C0", "C_dup", "layer-1", "ABC_123"] {
            validate_id(id).unwrap();
        }
    }

    #[test]
    fn invalid_ids_are_rejected() {
        for id in [
            "", "../x", "a/b", "a\\b", "a:b", "a b", "a.b", "中文", "a\nb",
        ] {
            assert!(validate_id(id).is_err(), "id {id:?} should be rejected");
        }
        let too_long = "x".repeat(MAX_ID_LEN + 1);
        assert!(validate_id(&too_long).is_err());
    }

    #[test]
    fn layer_frame_cel_constructors_reject_unsafe_ids() {
        assert!(Layer::new("../evil", "x").is_err());
        assert!(Frame::new("a/b").is_err());
        let image = Image::transparent(1, 1).unwrap();
        assert!(Cel::new("C0", "../evil", "F0", image.clone()).is_err());
        assert!(Cel::new("C0", "L1", "a/b", image).is_err());
    }

    fn layer_ids(doc: &Document) -> Vec<&str> {
        doc.layers()
            .iter()
            .map(|layer| layer.id().as_str())
            .collect()
    }

    #[test]
    fn group_blocks_are_contiguous_with_group_on_top() {
        let mut doc = Document::new(Size2::new(8, 8), "groups").unwrap();
        doc.add_layer(Layer::new("L1", "Base").unwrap()).unwrap();
        doc.add_layer(Layer::new_group("G", "Group").unwrap())
            .unwrap();
        doc.add_layer(Layer::new("A", "A").unwrap()).unwrap();
        doc.add_layer(Layer::new("B", "B").unwrap()).unwrap();
        doc.set_layer_group("A", Some("G")).unwrap();
        doc.set_layer_group("B", Some("G")).unwrap();

        assert_eq!(layer_ids(&doc), ["L1", "A", "B", "G"]);
        assert_eq!(
            doc.layer("A").unwrap().group().map(String::as_str),
            Some("G")
        );
        assert_eq!(doc.layer("G").unwrap().group(), None);

        // A scattered old order is gathered under the group row.
        doc.set_layer_order(&[
            "A".to_string(),
            "L1".to_string(),
            "B".to_string(),
            "G".to_string(),
        ])
        .unwrap();
        doc.normalize_group_blocks();
        assert_eq!(layer_ids(&doc), ["L1", "A", "B", "G"]);

        // Moving a child out leaves a valid block; the group stays contiguous.
        doc.set_layer_group("A", None).unwrap();
        assert_eq!(doc.layer("A").unwrap().group(), None);
        assert_eq!(layer_ids(&doc), ["L1", "A", "B", "G"]);
        assert_eq!(
            doc.layer("B").unwrap().group().map(String::as_str),
            Some("G")
        );
    }

    #[test]
    fn inserting_inside_a_group_block_keeps_it_contiguous() {
        let mut doc = Document::new(Size2::new(8, 8), "insert").unwrap();
        doc.add_layer(Layer::new("L1", "Base").unwrap()).unwrap();
        doc.add_layer(Layer::new_group("G", "Group").unwrap())
            .unwrap();
        doc.add_layer(Layer::new("A", "A").unwrap()).unwrap();
        doc.set_layer_group("A", Some("G")).unwrap();
        assert_eq!(layer_ids(&doc), ["L1", "A", "G"]);

        // A caller-supplied interior index must not split [A, G].
        doc.insert_layer(2, Layer::new("X", "X").unwrap()).unwrap();
        assert_eq!(layer_ids(&doc), ["L1", "X", "A", "G"]);
    }

    #[test]
    fn set_layer_order_rejects_bad_snapshots_without_losing_layers() {
        let mut doc = Document::new(Size2::new(8, 8), "order").unwrap();
        doc.add_layer(Layer::new("L2", "Two").unwrap()).unwrap();
        doc.add_layer(Layer::new_group("G", "Group").unwrap())
            .unwrap();
        let before_hash = doc.hash();
        let before_order = doc.layer_order();

        assert!(doc
            .set_layer_order(&["L1".to_string(), "L1".to_string(), "G".to_string()])
            .is_err());
        assert_eq!(doc.hash(), before_hash);
        assert_eq!(doc.layer_order(), before_order);
        assert!(doc
            .set_layer_order(&["L1".to_string(), "G".to_string()])
            .is_err());
        assert_eq!(doc.hash(), before_hash);
        assert_eq!(doc.layer_order(), before_order);
    }

    #[test]
    fn nested_group_blocks_stay_contiguous() {
        let mut doc = Document::new(Size2::new(8, 8), "nested").unwrap();
        doc.add_layer(Layer::new("L1", "Base").unwrap()).unwrap();
        doc.add_layer(Layer::new_group("G", "Outer").unwrap())
            .unwrap();
        doc.add_layer(Layer::new_group("H", "Inner").unwrap())
            .unwrap();
        doc.add_layer(Layer::new("C", "C").unwrap()).unwrap();
        doc.set_layer_group("H", Some("G")).unwrap();
        doc.set_layer_group("C", Some("H")).unwrap();
        assert_eq!(layer_ids(&doc), ["L1", "C", "H", "G"]);

        // Forcing the inner child above the outer group is normalized back.
        doc.set_layer_order(&[
            "L1".to_string(),
            "H".to_string(),
            "C".to_string(),
            "G".to_string(),
        ])
        .unwrap();
        doc.normalize_group_blocks();
        assert_eq!(layer_ids(&doc), ["L1", "C", "H", "G"]);
    }

    #[test]
    fn prune_empty_link_groups_moves_unreferenced_images_out() {
        let mut doc = Document::new(Size2::new(4, 4), "links").unwrap();
        doc.add_layer(Layer::new("L1", "Layer 1").unwrap()).unwrap();
        doc.add_frame(Frame::new("F0").unwrap()).unwrap();
        doc.add_frame(Frame::new("F1").unwrap()).unwrap();
        doc.add_link_group(
            "K1".to_string(),
            Image::filled(32, 32, Color::rgb(1, 2, 3)).unwrap(),
        )
        .unwrap();
        doc.add_cel(Cel::new_linked("C0", "L1", "F0", "K1").unwrap())
            .unwrap();
        doc.add_cel(Cel::new("C1", "L1", "F1", Image::transparent(4, 4).unwrap()).unwrap())
            .unwrap();

        doc.remove_frame("F0").unwrap();
        let pruned = doc.prune_empty_link_groups();
        assert_eq!(pruned.len(), 1);
        assert_eq!(pruned["K1"].data().len(), 32 * 32 * 4);
        assert!(doc.link_group_ids().is_empty());
    }
}
