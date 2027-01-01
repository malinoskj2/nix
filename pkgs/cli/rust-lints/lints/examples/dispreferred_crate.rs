use getopts::Options;

mod nix {
    pub fn local() -> bool {
        true
    }
}

fn parse(args: &[String]) -> bool {
    let options = getopts::Options::new();
    let _ = options.parse(args);
    nix::local()
}

fn main() {
    let _ = (Options::new(), parse(&[]));
}
