trait Shape {
    fn area(&self) -> f64;
}

struct Circle(f64);

struct Square(f64);

impl Shape for Circle {
    fn area(&self) -> f64 {
        3.0 * self.0 * self.0
    }
}

impl Shape for Square {
    fn area(&self) -> f64 {
        self.0 * self.0
    }
}

fn total(shapes: &[Box<dyn Shape>]) -> f64 {
    shapes.iter().map(|shape| shape.area()).sum()
}

trait Erased {
    fn run(&self);
}

struct Handler<T>(T);

impl<T> Erased for Handler<T> {
    fn run(&self) {}
}

fn run_all(handlers: &[Box<dyn Erased>]) {
    for handler in handlers {
        handler.run();
    }
}

pub mod api {
    pub trait Plugin {
        fn name(&self) -> &str;
    }

    struct Builtin;

    impl Plugin for Builtin {
        fn name(&self) -> &str {
            "builtin"
        }
    }

    pub fn names(plugins: &[&dyn Plugin]) -> usize {
        plugins.iter().map(|plugin| plugin.name().len()).sum()
    }
}

trait Buffer {
    fn bytes(&self) -> &[u8];
}

impl<const N: usize> Buffer for [u8; N] {
    fn bytes(&self) -> &[u8] {
        self
    }
}

fn total_len(buffers: &[&dyn Buffer]) -> usize {
    buffers.iter().map(|buffer| buffer.bytes().len()).sum()
}

trait Clock {
    fn now(&self) -> u64;
}

struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> u64 {
        0
    }
}

fn stamp(clock: &dyn Clock) -> u64 {
    clock.now()
}

#[cfg(test)]
mod tests {
    struct FixedClock;

    impl super::Clock for FixedClock {
        fn now(&self) -> u64 {
            1
        }
    }
}

trait Unused {}

impl Unused for u8 {}

fn main() {
    let shapes: Vec<Box<dyn Shape>> = vec![Box::new(Circle(1.0)), Box::new(Square(1.0))];
    let _ = total(&shapes);
    run_all(&[Box::new(Handler(1u8))]);
    let _ = stamp(&SystemClock);
    let _ = total_len(&[&[0u8; 3], &[0u8; 7]]);
}
