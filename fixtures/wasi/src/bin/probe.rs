// One program for the WASI host's tests: the first argument says what it does.
//   hello                 prints a greeting
//   args                  prints each argument, then each environment variable, one a line
//   cat PATH              prints a file
//   write PATH TEXT       writes TEXT to PATH, making its folders
//   ls PATH               prints a folder's names, sorted
//   rm PATH               removes a file
//   exit N                exits with code N
//   stdin                 copies its input to its output in capitals; says on stderr how many bytes it read
//   time                  checks the clocks and randomness answer, and says so
//   spin                  never exits
//   trap                  stops on an unreachable instruction
// A failed file request prints the error to stderr and exits with code 3.
use std::io::{Read, Write};

fn fail(what: &str, error: std::io::Error) -> ! {
    eprintln!("{what}: {:?}: {error}", error.kind());
    std::process::exit(3);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |i: usize| args.get(i).cloned().unwrap_or_default();
    match arg(1).as_str() {
        "hello" => println!("hello from a component"),
        "args" => {
            for a in &args { println!("arg {a}"); }
            let mut vars: Vec<(String, String)> = std::env::vars().collect();
            vars.sort();
            for (k, v) in vars { println!("env {k}={v}"); }
        }
        "cat" => match std::fs::read(arg(2)) {
            Ok(bytes) => std::io::stdout().write_all(&bytes).unwrap(),
            Err(error) => fail(&arg(2), error),
        },
        "write" => {
            let path = std::path::PathBuf::from(arg(2));
            if let Some(parent) = path.parent() {
                if let Err(error) = std::fs::create_dir_all(parent) { fail(&arg(2), error) }
            }
            if let Err(error) = std::fs::write(&path, arg(3)) { fail(&arg(2), error) }
        }
        "ls" => match std::fs::read_dir(arg(2)) {
            Ok(entries) => {
                let mut names: Vec<String> = entries.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
                names.sort();
                for n in names { println!("{n}"); }
            }
            Err(error) => fail(&arg(2), error),
        },
        "rm" => if let Err(error) = std::fs::remove_file(arg(2)) { fail(&arg(2), error) },
        "exit" => std::process::exit(arg(2).parse().unwrap_or(1)),
        "stdin" => {
            let mut input = Vec::new();
            std::io::stdin().read_to_end(&mut input).unwrap();
            std::io::stdout().write_all(&input.to_ascii_uppercase()).unwrap();
            eprintln!("read {} bytes", input.len());
        }
        "time" => {
            let start = std::time::Instant::now();
            let wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap();
            let mut map = std::collections::HashMap::new();
            map.insert(1, 2);
            println!("wall after 2020: {}", wall.as_secs() > 1_577_836_800);
            println!("monotonic moves forward: {}", start.elapsed() >= std::time::Duration::ZERO);
            println!("random keyed map: {}", map.len() == 1);
        }
        "spin" => {
            let mut n: u64 = 0;
            loop { n = std::hint::black_box(n.wrapping_add(1)); }
        }
        "trap" => std::process::abort(),
        other => { eprintln!("unknown command {other:?}"); std::process::exit(2); }
    }
}
