use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::message::Fields;

#[derive(Debug, Default)]
pub(crate) struct Pages {
    cursors: BTreeSet<String>,
    bytes: usize,
}

impl Pages {
    pub(crate) fn record(&mut self, bytes: usize, next: Option<&str>) -> Result<()> {
        const MAX_PAGES: usize = 128;
        self.bytes += bytes;
        ensure!(self.bytes <= 16 * 1024 * 1024, "listing exceeded 16 MiB");
        if let Some(cursor) = next {
            ensure!(
                self.cursors.len() + 1 < MAX_PAGES,
                "listing exceeded {MAX_PAGES} pages"
            );
            ensure!(
                self.cursors.insert(cursor.to_owned()),
                "repeated listing cursor"
            );
        }
        Ok(())
    }
}

#[test]
fn list_budget_includes_the_last_page() -> Result<()> {
    let mut pages = Pages::default();
    pages.record(15 * 1024 * 1024, Some("more"))?;
    assert!(pages.record(1024 * 1024 + 1, None).is_err());
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Listing {
    Tools,
    Prompts,
    Resources,
    ResourceTemplates,
}

impl Listing {
    pub(crate) const ALL: [Self; 4] = [
        Self::Tools,
        Self::Prompts,
        Self::Resources,
        Self::ResourceTemplates,
    ];

    pub(crate) fn from_method(method: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|listing| listing.method() == method)
    }

    pub(crate) fn method(self) -> &'static str {
        match self {
            Self::Tools => "tools/list",
            Self::Prompts => "prompts/list",
            Self::Resources => "resources/list",
            Self::ResourceTemplates => "resources/templates/list",
        }
    }

    pub(crate) fn items(self) -> &'static str {
        match self {
            Self::Tools => "tools",
            Self::Prompts => "prompts",
            Self::Resources => "resources",
            Self::ResourceTemplates => "resourceTemplates",
        }
    }

    pub(crate) fn capability(self) -> &'static str {
        match self {
            Self::Tools => "tools",
            Self::Prompts => "prompts",
            Self::Resources | Self::ResourceTemplates => "resources",
        }
    }

    pub(crate) fn changed(self) -> &'static str {
        match self {
            Self::Tools => "notifications/tools/list_changed",
            Self::Prompts => "notifications/prompts/list_changed",
            Self::Resources | Self::ResourceTemplates => "notifications/resources/list_changed",
        }
    }

    pub(crate) fn offered_by(self, initialize: &Fields) -> bool {
        initialize
            .get("capabilities")
            .and_then(|capabilities| capabilities.get(self.capability()))
            .is_some_and(Value::is_object)
    }
}

/// Only Zword announces that it exits by itself once nothing runs in it.
pub(crate) fn exits_when_idle(initialize: &Fields) -> bool {
    initialize
        .get("_meta")
        .and_then(|meta| meta.get("zword/launch"))
        .and_then(|launch| launch.get("idle_shutdown_secs"))
        .and_then(Value::as_u64)
        .is_some_and(|seconds| seconds > 0)
}

#[derive(Debug, Clone, Copy)]
struct Span {
    start: usize,
    end: usize,
}

impl Span {
    fn of(part: &RawValue, text: &str) -> Self {
        let start = part.get().as_ptr().addr() - text.as_ptr().addr();
        Self {
            start,
            end: start + part.get().len(),
        }
    }
}

/// Some catalogs are over a megabyte and every agent has one of them per server, so an idle
/// stand-in leaves the build's capture on disk and only remembers where each answer is.
#[derive(Debug)]
enum Text {
    OnDisk(File),
    InMemory(String),
}

/// What a server answers to the handshake and the list requests. A manifest without results
/// belongs to a server whose lists depend on the project, so they are known once it has run.
#[derive(Debug)]
pub(crate) struct Catalog {
    text: Text,
    initialize: Span,
    listings: Option<Vec<(Listing, Span)>>,
}

impl Catalog {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let mut file =
            File::open(path).with_context(|| format!("cannot open {}", path.display()))?;
        let mut text = String::new();
        file.read_to_string(&mut text)
            .with_context(|| format!("cannot read {}", path.display()))?;
        let (initialize, listings) =
            index(&text).with_context(|| format!("{} is no manifest", path.display()))?;

        Ok(Self {
            text: Text::OnDisk(file),
            initialize,
            listings,
        })
    }

    pub(crate) fn from_manifest(manifest: String) -> Result<Self> {
        let (initialize, listings) = index(&manifest)?;

        Ok(Self {
            text: Text::InMemory(manifest),
            initialize,
            listings,
        })
    }

    pub(crate) fn is_listed(&self) -> bool {
        self.listings.is_some()
    }

    pub(crate) fn initialize(&self) -> Result<Fields> {
        let mut text = Vec::new();
        self.copy(self.initialize, &mut text)?;
        serde_json::from_slice(&text).context("the manifest's initialize answer is no object")
    }

    pub(crate) fn has(&self, listing: Listing) -> bool {
        self.span(listing).is_some()
    }

    pub(crate) fn write_result(
        &self,
        listing: Listing,
        out: &mut (impl Write + ?Sized),
    ) -> io::Result<()> {
        match self.span(listing) {
            Some(span) => self.copy(span, out),
            None => out.write_all(b"{}"),
        }
    }

    pub(crate) fn list(&self, listing: Listing) -> Result<Vec<Value>> {
        let mut text = Vec::new();
        self.write_result(listing, &mut text)?;
        let mut result: Fields = serde_json::from_slice(&text)?;

        match result.remove(listing.items()) {
            Some(Value::Array(items)) => Ok(items),
            _ => Ok(Vec::new()),
        }
    }

    fn span(&self, listing: Listing) -> Option<Span> {
        self.listings
            .iter()
            .flatten()
            .find(|(listed, _)| *listed == listing)
            .map(|(_, span)| *span)
    }

    fn copy(&self, span: Span, out: &mut (impl Write + ?Sized)) -> io::Result<()> {
        let file = match &self.text {
            Text::OnDisk(file) => file,
            Text::InMemory(text) => {
                return out.write_all(&text.as_bytes()[span.start..span.end]);
            }
        };

        let mut chunk = [0; 8192];
        let mut at = span.start;
        while at < span.end {
            let size = chunk.len().min(span.end - at);
            let part = &mut chunk[..size];
            file.read_exact_at(part, at as u64)?;
            out.write_all(part)?;
            at += size;
        }

        Ok(())
    }
}

type Index = (Span, Option<Vec<(Listing, Span)>>);

fn index(text: &str) -> Result<Index> {
    ensure!(
        !text.trim_end().contains('\n'),
        "it is not a single line, so its parts are no JSON-RPC lines"
    );

    let manifest: BTreeMap<String, &RawValue> = serde_json::from_str(text)?;
    let initialize = manifest
        .get("initialize")
        .context("it has no initialize answer")?;
    let initialize = Span::of(initialize, text);
    let Some(results) = manifest.get("results") else {
        return Ok((initialize, None));
    };

    let results: BTreeMap<String, &RawValue> =
        serde_json::from_str(results.get()).context("its results are no object")?;
    let listings = Listing::ALL
        .into_iter()
        .filter_map(|listing| {
            let result = results.get(listing.method())?;
            Some((listing, Span::of(result, text)))
        })
        .collect();

    Ok((initialize, Some(listings)))
}
