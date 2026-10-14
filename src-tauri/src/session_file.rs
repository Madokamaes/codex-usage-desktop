use std::{
    fs::File,
    io::{self, BufRead, BufReader, ErrorKind, Read},
    path::{Path, PathBuf},
};

pub fn is_compressed(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".jsonl.zst"))
}

pub fn is_session_file(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") || is_compressed(path)
}

// Compression changes storage, not the session's cache key or account assignment.
pub fn logical_path(path: &Path) -> PathBuf {
    if is_compressed(path) {
        path.with_extension("")
    } else {
        path.to_path_buf()
    }
}

pub fn open_reader(path: &Path) -> io::Result<Box<dyn BufRead>> {
    let plain = logical_path(path);
    match File::open(&plain) {
        Ok(file) => Ok(Box::new(BufReader::new(file))),
        Err(error) if error.kind() == ErrorKind::NotFound && is_session_file(path) => {
            let file = File::open(plain.with_extension("jsonl.zst"))?;
            let decoder = zstd::stream::read::Decoder::new(file)?;
            Ok(Box::new(BufReader::new(decoder)))
        }
        Err(error) => Err(error),
    }
}

pub fn read_to_string(path: &Path) -> io::Result<String> {
    let mut content = String::new();
    open_reader(path)?.read_to_string(&mut content)?;
    Ok(content)
}
