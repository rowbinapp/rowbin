//! Windows equivalents of the file identity and process group operations
//! used by the Unix service. Never identify a grant by pathname alone.
use anyhow::{Result, ensure};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FileBasicInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx,
    },
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
        Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
    },
    UI::Shell::ShellExecuteW,
};

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn open(path: &Path, folder: bool) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(
            FILE_FLAG_OPEN_REPARSE_POINT
                | if folder {
                    FILE_FLAG_BACKUP_SEMANTICS
                } else {
                    0
                },
        )
        .open(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && if folder {
                metadata.is_dir()
            } else {
                metadata.is_file()
            },
        "Refusing a reparse point or unexpected file type"
    );
    Ok(file)
}

pub struct Identity {
    pub volume: u64,
    pub index: u64,
    pub write: i64,
    pub change: i64,
}
pub fn identity(file: &File) -> io::Result<Identity> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // Both structures are initialized by the kernel for the same live handle.
    unsafe {
        check(GetFileInformationByHandle(file.as_raw_handle(), &mut info))?;
        check(GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            std::ptr::from_mut(&mut basic).cast(),
            size_of_val(&basic) as u32,
        ))?;
    }
    Ok(Identity {
        volume: info.dwVolumeSerialNumber as u64,
        index: ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
        write: basic.LastWriteTime,
        change: basic.ChangeTime,
    })
}

// A job handle owns the process tree. Dropping it also stops OCR subprocesses.
pub fn job(pid: u32) -> io::Result<OwnedHandle> {
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        let child = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if child.is_null() {
            return Err(io::Error::last_os_error());
        }
        let child = OwnedHandle::from_raw_handle(child);
        check(AssignProcessToJobObject(raw, child.as_raw_handle()))?;
        Ok(job)
    }
}
pub fn open_browser(url: &str) -> Result<()> {
    let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
    // The provider validates the HTTPS origin. Pass it to Windows as a URL,
    // never interpolate it into a shell command.
    let result = unsafe { ShellExecuteW(null_mut(), null(), url.as_ptr(), null(), null(), 1) };
    ensure!(result as usize > 32, "Unable to open the browser");
    Ok(())
}
