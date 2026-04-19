extern crate napi_build;

fn main() {
    // Generate the napi boilerplate (.node setup) so cargo produces a
    // Node-loadable dylib. Standard napi-rs incantation.
    napi_build::setup();
}
