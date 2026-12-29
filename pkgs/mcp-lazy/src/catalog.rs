use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::message::Fields;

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

/// A capture on disk. Some catalogs are over a megabyte and every agent has one of these per
/// server, so an idle stand-in remembers where each answer is instead of its text.
#[derive(Debug)]
pub(crate) struct Catalog {
    file: File,
    initialize: Span,
    listings: Vec<(Listing, Span)>,
}

impl Catalog {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let mut file =
            File::open(path).with_context(|| format!("cannot open {}", path.display()))?;
        let mut text = String::new();
        file.read_to_string(&mut text)
            .with_context(|| format!("cannot read {}", path.display()))?;
        ensure!(
            !text.trim_end().contains('\n'),
            "{} is not a single line, so its parts are no JSON-RPC lines",
            path.display()
        );

        let manifest: BTreeMap<String, &RawValue> = serde_json::from_str(&text)
            .with_context(|| format!("{} is not a manifest", path.display()))?;
        let initialize = manifest
            .get("initialize")
            .context("the manifest has no initialize answer")?;
        let results = manifest
            .get("results")
            .context("the manifest has no results")?;
        let results: BTreeMap<String, &RawValue> =
            serde_json::from_str(results.get()).context("the manifest's results are no object")?;

        let initialize = Span::of(initialize, &text);
        let listings = Listing::ALL
            .into_iter()
            .filter_map(|listing| {
                let result = results.get(listing.method())?;
                Some((listing, Span::of(result, &text)))
            })
            .collect();

        Ok(Self {
            file,
            initialize,
            listings,
        })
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
            .find(|(listed, _)| *listed == listing)
            .map(|(_, span)| *span)
    }

    fn copy(&self, span: Span, out: &mut (impl Write + ?Sized)) -> io::Result<()> {
        let mut chunk = [0; 8192];
        let mut at = span.start;
        while at < span.end {
            let size = chunk.len().min(span.end - at);
            let part = &mut chunk[..size];
            self.file.read_exact_at(part, at as u64)?;
            out.write_all(part)?;
            at += size;
        }

        Ok(())
    }
}
