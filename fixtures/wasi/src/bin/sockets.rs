// Asks for a network connection: its component imports wasi:sockets, which a holospace never links.
fn main() {
    match std::net::TcpStream::connect("127.0.0.1:80") {
        Ok(_) => println!("connected"),
        Err(error) => println!("not connected: {error}"),
    }
}
