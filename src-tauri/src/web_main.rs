#[tokio::main(flavor = "multi_thread")]
async fn main() {
    if let Err(error) = llm_wiki_lib::web_server::run().await {
        eprintln!("[web] fatal: {error}");
        std::process::exit(1);
    }
}
