// Native macOS camera surface for the Sherlock launcher.
//
// The camera stays entirely native: the webview never receives frames or
// media, and the mirror view owns the AVCaptureSession lifecycle. Photos,
// silent video, ring light, folder, and conceal/reveal commands all flow
// through sherlock_camera_action() (contract in camera.h).
//
// Lifetime rules that keep ARC and delegate ownership safe:
//  - AVCaptureMovieFileOutput holds its recording delegate weakly, so the
//    SherlockRecorder acting as delegate is retained in a file-scope static
//    until AVFoundation has finalized the file.
//  - In-flight photo capture delegates are retained in `pendingShots` until
//    delivery, so a capture can never outlive its delegate.
//  - Blocks that touch the mirror reference it weakly; blocks that must
//    outlive a dismissed mirror (recording finalization) own the session.
//  - All statics are touched on the AppKit main thread only.

#import "camera.h"

#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>

@class SherlockMirror;
@class SherlockRecorder;
@class SherlockPhotoShot;

/// The live mirror view, or nil when no preview is mounted. Main thread only.
static SherlockMirror *mirror;
static dispatch_queue_t captureQueue;
/// Strong hold on the current recording (and its delegate) until the file is
/// finalized; non-nil also means a previous file is still being written.
static SherlockRecorder *activeRecorder;
/// In-flight photo capture delegates, retained until AVFoundation delivers.
static NSMutableArray<SherlockPhotoShot *> *pendingShots;

static NSString *const kSherlockFolderName = @"Sherlock Camera";
static NSTimeInterval const kSherlockBannerSeconds = 3.5;

static NSURL *SherlockCameraFolderURL(void) {
    NSURL *pictures = [[[NSFileManager defaultManager] URLsForDirectory:NSPicturesDirectory
                                                                inDomains:NSUserDomainMask] firstObject];
    return [pictures URLByAppendingPathComponent:kSherlockFolderName isDirectory:YES];
}

/// Creates ~/Pictures/Sherlock Camera when missing. Returns YES once the
/// folder exists; *outError explains why it does not.
static BOOL SherlockEnsureCameraFolder(NSError **outError) {
    NSURL *folder = SherlockCameraFolderURL();
    NSFileManager *fileManager = NSFileManager.defaultManager;
    if ([fileManager createDirectoryAtURL:folder withIntermediateDirectories:YES attributes:nil error:outError]) {
        return YES;
    }
    return NO;
}

/// Unique, human-readable capture URL inside the Sherlock Camera folder.
static NSURL *SherlockUniqueCaptureURL(NSString *prefix, NSString *extension) {
    static NSDateFormatter *formatter;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        formatter = [[NSDateFormatter alloc] init];
        formatter.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
        formatter.dateFormat = @"yyyyMMdd-HHmmss";
    });
    // Several shots can be in flight before the first file exists.
    NSString *name = [NSString stringWithFormat:@"%@-%@-%@.%@", prefix,
        [formatter stringFromDate:NSDate.date], NSUUID.UUID.UUIDString, extension];
    return [SherlockCameraFolderURL() URLByAppendingPathComponent:name isDirectory:NO];
}

@interface SherlockCameraStart : NSObject
@property(atomic) BOOL cancelled;
- (void)run:(AVCaptureSession *)session;
@end

/// Owns one .mov recording's lifetime. Retained by `activeRecorder` until
/// AVFoundation finalizes the file, because the movie output only weakly
/// references its recording delegate. When the mirror was dismissed
/// mid-recording, `session` keeps the capture session alive so teardown waits
/// for finalization instead of truncating the file.
@interface SherlockRecorder : NSObject <AVCaptureFileOutputRecordingDelegate>
@property(nonatomic, assign) BOOL active;
@property(nonatomic, strong) NSURL *fileURL;
// Retained across dismissal until the delegate's main-thread cleanup.
@property(nonatomic, strong) AVCaptureSession *session;
@end

/// One in-flight photo capture, retained by `pendingShots` until delivery.
@interface SherlockPhotoShot : NSObject <AVCapturePhotoCaptureDelegate>
@property(nonatomic, strong) NSURL *fileURL;
@end

// Keep the preview entirely native. Only the preview layer consumes camera data.
@interface SherlockMirror : NSView
@property(nonatomic, strong) SherlockCameraStart *startup;
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) NSTextField *status;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
// Capture outputs and the active device. Created and set on the main thread
// in startPreview; the capture queue receives them as block captures.
@property(nonatomic, strong) AVCapturePhotoOutput *photoOutput;
@property(nonatomic, strong) AVCaptureMovieFileOutput *movieOutput;
// Ring-light state and native overlays; main thread only.
@property(nonatomic, assign) BOOL lightOn;
@property(nonatomic, strong) NSView *ringLight;
@property(nonatomic, strong) NSView *recIndicator;
@property(nonatomic, strong) NSView *banner;
@property(nonatomic, strong) NSTextField *bannerLabel;
@property(nonatomic, assign) NSInteger bannerGeneration;
/// Shows a transient native toast. Main thread only; call sites marshal.
- (void)report:(NSString *)message;
@end

/// Current post-action state bits (recording, light). Main thread only.
static uint32_t sherlock_camera_flags(void) {
    uint32_t flags = 0;
    if (activeRecorder && activeRecorder.active) flags |= SherlockCameraFlagRecording;
    if (mirror.lightOn) flags |= SherlockCameraFlagLightOn;
    return flags;
}

static void showCameraStatus(AVCaptureSession *session, NSString *message) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (mirror.session != session) return;
        mirror.preview.hidden = message != nil;
        mirror.status.hidden = message == nil;
        if (message) mirror.status.stringValue = message;
    });
}

static NSString *const unavailable = @"Camera unavailable. Close the preview and try again.";

@implementation SherlockCameraStart
- (void)run:(AVCaptureSession *)session {
    if (self.cancelled) return;
    [session startRunning];
    if (self.cancelled) [session stopRunning];
    else if (!session.running) showCameraStatus(session, unavailable);
}
@end

@implementation SherlockMirror
- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    NSView *view = self;
    view.wantsLayer = YES;
    view.layer.backgroundColor = NSColor.blackColor.CGColor;
    self.status = [NSTextField wrappingLabelWithString:@"Starting camera…"];
    self.status.textColor = NSColor.whiteColor;
    self.status.alignment = NSTextAlignmentCenter;
    self.status.translatesAutoresizingMaskIntoConstraints = NO;
    [view addSubview:self.status];
    [NSLayoutConstraint activateConstraints:@[
        [self.status.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
        [self.status.centerYAnchor constraintEqualToAnchor:view.centerYAnchor],
        [self.status.widthAnchor constraintEqualToAnchor:view.widthAnchor multiplier:0.85],
    ]];
    [self installOverlays];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(closeForHide:)
        name:NSApplicationWillHideNotification object:NSApp];
    return self;
}

/// Ring light border, REC indicator, and status banner above the preview.
- (void)installOverlays {
    NSView *view = self;

    // Ring light: thick bright white inset border with a soft glow.
    NSView *ring = [[NSView alloc] initWithFrame:NSZeroRect];
    ring.wantsLayer = YES;
    ring.layer.borderWidth = 24.0;
    ring.layer.borderColor = NSColor.whiteColor.CGColor;
    ring.layer.shadowColor = NSColor.whiteColor.CGColor;
    ring.layer.shadowOpacity = 0.9;
    ring.layer.shadowRadius = 6.0;
    ring.layer.shadowOffset = NSMakeSize(0, 0);
    ring.hidden = YES;
    ring.translatesAutoresizingMaskIntoConstraints = NO;
    [view addSubview:ring];
    self.ringLight = ring;
    [NSLayoutConstraint activateConstraints:@[
        [ring.leadingAnchor constraintEqualToAnchor:view.leadingAnchor constant:6],
        [ring.trailingAnchor constraintEqualToAnchor:view.trailingAnchor constant:-6],
        [ring.topAnchor constraintEqualToAnchor:view.topAnchor constant:6],
        [ring.bottomAnchor constraintEqualToAnchor:view.bottomAnchor constant:-6],
    ]];

    // REC indicator: dark pill with a red dot, top-left, visible while recording.
    NSView *pill = [[NSView alloc] initWithFrame:NSZeroRect];
    pill.wantsLayer = YES;
    pill.layer.backgroundColor = [NSColor colorWithWhite:0 alpha:0.55].CGColor;
    pill.layer.cornerRadius = 12;
    pill.translatesAutoresizingMaskIntoConstraints = NO;
    NSView *dot = [[NSView alloc] initWithFrame:NSZeroRect];
    dot.wantsLayer = YES;
    dot.layer.backgroundColor = [NSColor colorWithRed:1.0 green:0.23 blue:0.19 alpha:1.0].CGColor;
    dot.layer.cornerRadius = 5;
    dot.translatesAutoresizingMaskIntoConstraints = NO;
    NSTextField *recLabel = [NSTextField labelWithString:@"REC"];
    recLabel.textColor = NSColor.whiteColor;
    recLabel.font = [NSFont boldSystemFontOfSize:11];
    recLabel.translatesAutoresizingMaskIntoConstraints = NO;
    [pill addSubview:dot];
    [pill addSubview:recLabel];
    [view addSubview:pill];
    self.recIndicator = pill;
    pill.hidden = YES;
    [NSLayoutConstraint activateConstraints:@[
        [pill.leadingAnchor constraintEqualToAnchor:view.leadingAnchor constant:12],
        [pill.topAnchor constraintEqualToAnchor:view.topAnchor constant:12],
        [dot.leadingAnchor constraintEqualToAnchor:pill.leadingAnchor constant:9],
        [dot.centerYAnchor constraintEqualToAnchor:pill.centerYAnchor],
        [dot.widthAnchor constraintEqualToConstant:10],
        [dot.heightAnchor constraintEqualToConstant:10],
        [recLabel.leadingAnchor constraintEqualToAnchor:dot.trailingAnchor constant:6],
        [recLabel.trailingAnchor constraintEqualToAnchor:pill.trailingAnchor constant:-11],
        [recLabel.topAnchor constraintEqualToAnchor:pill.topAnchor constant:5],
        [recLabel.bottomAnchor constraintEqualToAnchor:pill.bottomAnchor constant:-5],
    ]];

    // Banner: transient native toasts (capture results, errors), bottom-center.
    NSView *banner = [[NSView alloc] initWithFrame:NSZeroRect];
    banner.wantsLayer = YES;
    banner.layer.backgroundColor = [NSColor colorWithWhite:0 alpha:0.72].CGColor;
    banner.layer.cornerRadius = 8;
    banner.translatesAutoresizingMaskIntoConstraints = NO;
    NSTextField *bannerLabel = [NSTextField wrappingLabelWithString:@""];
    bannerLabel.textColor = NSColor.whiteColor;
    bannerLabel.font = [NSFont systemFontOfSize:12];
    bannerLabel.alignment = NSTextAlignmentCenter;
    bannerLabel.translatesAutoresizingMaskIntoConstraints = NO;
    [banner addSubview:bannerLabel];
    [view addSubview:banner];
    self.banner = banner;
    self.bannerLabel = bannerLabel;
    banner.hidden = YES;
    [NSLayoutConstraint activateConstraints:@[
        [banner.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
        [banner.bottomAnchor constraintEqualToAnchor:view.bottomAnchor constant:-14],
        [banner.widthAnchor constraintLessThanOrEqualToAnchor:view.widthAnchor multiplier:0.9],
        [bannerLabel.topAnchor constraintEqualToAnchor:banner.topAnchor constant:6],
        [bannerLabel.bottomAnchor constraintEqualToAnchor:banner.bottomAnchor constant:-6],
        [bannerLabel.leadingAnchor constraintEqualToAnchor:banner.leadingAnchor constant:12],
        [bannerLabel.trailingAnchor constraintEqualToAnchor:banner.trailingAnchor constant:-12],
    ]];
}

/// Shows a transient native toast. Main thread only; call sites marshal.
- (void)report:(NSString *)message {
    if (!message.length) return;
    self.bannerGeneration += 1;
    NSInteger generation = self.bannerGeneration;
    self.bannerLabel.stringValue = message;
    self.banner.hidden = NO;
    __weak typeof(self) weakSelf = self;
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(kSherlockBannerSeconds * NSEC_PER_SEC)),
        dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) strongSelf = weakSelf;
            if (strongSelf.bannerGeneration == generation) strongSelf.banner.hidden = YES;
        });
}

- (void)visibilityChanged:(NSNotification *)note {
    if (!self.window.visible) [self stopPreview];
}
- (void)closeForHide:(NSNotification *)note { [self stopPreview]; }

- (void)stopPreview {
    self.startup.cancelled = YES;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    AVCaptureSession *session = self.session;
    AVCaptureMovieFileOutput *movieOutput = self.movieOutput;
    [self removeFromSuperview];
    mirror = nil;
    if (activeRecorder && activeRecorder.active) {
        // Dismissed/parked mid-recording: hold the session, finalize the file
        // first, and let the recorder stop the session once AVFoundation has
        // written it. Stopping the session here would truncate the movie.
        activeRecorder.session = session;
        activeRecorder.active = NO;
        [movieOutput stopRecording];
        return;
    }
    if (session) dispatch_async(captureQueue, ^{ [session stopRunning]; });
}

- (void)cameraUnavailable:(NSNotification *)note {
    showCameraStatus(note.object, unavailable);
}

- (void)interruptionChanged:(NSNotification *)note {
    showCameraStatus(note.object, [note.name isEqual:AVCaptureSessionWasInterruptedNotification]
        ? @"Camera interrupted. Waiting for it to resume…" : nil);
}

- (void)startPreview {
    if (mirror != self) return;
    if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] != AVAuthorizationStatusAuthorized) {
        self.status.stringValue = @"Allow Sherlock in System Settings → Privacy & Security → Camera, then reopen Camera.";
        return;
    }
    AVCaptureSession *session = [AVCaptureSession new];
    SherlockCameraStart *startup = [SherlockCameraStart new];
    self.startup = startup;
    self.session = session;
    // Attach photo and movie outputs up front so captures need no mid-stream
    // reconfiguration. The default photo settings produce JPEG on macOS.
    AVCapturePhotoOutput *photoOutput = [AVCapturePhotoOutput new];
    AVCaptureMovieFileOutput *movieOutput = [AVCaptureMovieFileOutput new];
    self.photoOutput = photoOutput;
    self.movieOutput = movieOutput;
    dispatch_async(captureQueue, ^{
        if (startup.cancelled) return;
        AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:nil] : nil;
        if (!input || ![session canAddInput:input]) {
            showCameraStatus(session, unavailable);
            return;
        }
        [session addInput:input];
        if ([session canAddOutput:photoOutput]) [session addOutput:photoOutput];
        if ([session canAddOutput:movieOutput]) [session addOutput:movieOutput];
        dispatch_async(dispatch_get_main_queue(), ^{
            // Closing while permission or device discovery is pending cancels startup.
            if (mirror.session != session) return;
            mirror.preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
            mirror.preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
            mirror.preview.masksToBounds = YES;
            AVCaptureConnection *connection = mirror.preview.connection;
            if (connection.isVideoMirroringSupported) {
                connection.automaticallyAdjustsVideoMirroring = NO;
                connection.videoMirrored = YES;
            }
            mirror.preview.frame = mirror.bounds;
            mirror.preview.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
            [mirror.layer insertSublayer:mirror.preview atIndex:0];
            mirror.status.hidden = YES;
            [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(cameraUnavailable:)
                name:AVCaptureSessionRuntimeErrorNotification object:session];
            for (NSString *name in @[AVCaptureSessionWasInterruptedNotification,
                                     AVCaptureSessionInterruptionEndedNotification]) {
                [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(interruptionChanged:)
                    name:name object:session];
            }
            dispatch_async(captureQueue, ^{ [startup run:session]; });
        });
    });
}
@end

@implementation SherlockRecorder

// AVCaptureFileOutputRecordingDelegate — invoked on an arbitrary queue once
// AVFoundation has finished writing (or failing) the file.
- (void)captureOutput:(AVCaptureFileOutput *)output
    didFinishRecordingToOutputFileAtURL:(NSURL *)outputFileURL
                        fromConnections:(NSArray<AVCaptureConnection *> *)connections
                                  error:(NSError *)error {
    SherlockRecorder *finished = self;
    // A mirror dismissed mid-recording parked its session here; stopping the
    // session only after finalization keeps the movie intact.
    dispatch_async(dispatch_get_main_queue(), ^{
        AVCaptureSession *session = finished.session;
        finished.session = nil;
        if (session) dispatch_async(captureQueue, ^{ [session stopRunning]; });
        if (activeRecorder != finished) return; // Superseded or already released.
        activeRecorder = nil; // File finalized: drop the strong delegate hold.
        mirror.recIndicator.hidden = YES;
        if (error) {
            NSLog(@"Sherlock camera: recording failed: %@", error);
            [mirror report:@"Recording failed."];
        } else {
            [mirror report:[NSString stringWithFormat:@"Saved %@", outputFileURL.lastPathComponent]];
        }
    });
}
@end

@implementation SherlockPhotoShot

// AVCapturePhotoCaptureDelegate — delivered on a shared non-main queue.
- (void)captureOutput:(AVCapturePhotoOutput *)output
    didFinishProcessingPhoto:(AVCapturePhoto *)photo
                       error:(NSError *)error {
    SherlockPhotoShot *shot = self;
    dispatch_async(dispatch_get_main_queue(), ^{ [pendingShots removeObject:shot]; });
    if (error || !photo) {
        NSLog(@"Sherlock camera: photo capture failed: %@", error ?: @"no photo delivered");
        dispatch_async(dispatch_get_main_queue(), ^{ [mirror report:@"Couldn't take the photo."]; });
        return;
    }
    NSData *data = [photo fileDataRepresentation];
    if (!data) {
        NSLog(@"Sherlock camera: photo flattening failed");
        dispatch_async(dispatch_get_main_queue(), ^{ [mirror report:@"Couldn't take the photo."]; });
        return;
    }
    NSURL *fileURL = self.fileURL;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *writeError = nil;
        if (![data writeToURL:fileURL options:NSDataWritingWithoutOverwriting error:&writeError]) {
            NSLog(@"Sherlock camera: photo write failed: %@", writeError);
            dispatch_async(dispatch_get_main_queue(), ^{ [mirror report:@"Couldn't save the photo."]; });
            return;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            [mirror report:[NSString stringWithFormat:@"Saved %@", fileURL.lastPathComponent]];
        });
    });
}
@end

#pragma mark - Actions

/// Snapshot: photo → JPEG in ~/Pictures/Sherlock Camera. Main thread only.
static uint32_t sherlock_camera_take_photo(void) {
    SherlockMirror *view = mirror;
    uint32_t flags = sherlock_camera_flags();
    if (!view.session.running || ![view.photoOutput connectionWithMediaType:AVMediaTypeVideo].active) {
        if (view) [view report:@"Camera is not ready yet."];
        return flags | SherlockCameraFlagRejected;
    }
    NSError *error = nil;
    if (!SherlockEnsureCameraFolder(&error)) {
        NSLog(@"Sherlock camera: folder creation failed: %@", error);
        [view report:@"Couldn't create the Sherlock Camera folder."];
        return flags | SherlockCameraFlagRejected;
    }
    SherlockPhotoShot *shot = [SherlockPhotoShot new];
    shot.fileURL = SherlockUniqueCaptureURL(@"photo", @"jpg");
    if (!pendingShots) pendingShots = [NSMutableArray new];
    [pendingShots addObject:shot];
    AVCapturePhotoSettings *settings = [AVCapturePhotoSettings photoSettings]; // JPEG on macOS.
    // Fire-and-forget: failures (including a dying session) arrive through the
    // shot's delegate, which reports natively and releases the strong hold.
    [view.photoOutput capturePhotoWithSettings:settings delegate:shot];
    return flags;
}

/// Snapshot: begin a silent (video-only) .mov recording. Main thread only.
static uint32_t sherlock_camera_start_recording(void) {
    SherlockMirror *view = mirror;
    uint32_t flags = sherlock_camera_flags();
    if (!view.session.running || ![view.movieOutput connectionWithMediaType:AVMediaTypeVideo].active) {
        if (view) [view report:@"Camera is not ready yet."];
        return flags | SherlockCameraFlagRejected;
    }
    if (activeRecorder) {
        [view report:@"The previous recording is still saving."];
        return flags | SherlockCameraFlagRejected;
    }
    NSError *error = nil;
    if (!SherlockEnsureCameraFolder(&error)) {
        NSLog(@"Sherlock camera: folder creation failed: %@", error);
        [view report:@"Couldn't create the Sherlock Camera folder."];
        return flags | SherlockCameraFlagRejected;
    }
    NSURL *fileURL = SherlockUniqueCaptureURL(@"video", @"mov");
    SherlockRecorder *recorder = [SherlockRecorder new];
    recorder.fileURL = fileURL;
    recorder.active = YES;
    // Fire-and-forget: even a refused start still delivers
    // didFinishRecordingToOutputFileAtURL:...error:, which releases the hold
    // and reports the failure natively.
    [view.movieOutput startRecordingToOutputFileURL:fileURL recordingDelegate:recorder];
    activeRecorder = recorder; // Retained until didFinishRecording finalizes.
    view.recIndicator.hidden = NO;
    return flags | SherlockCameraFlagRecording;
}

/// Snapshot: stop and finalize the recording. Main thread only. Finalization
/// completes asynchronously; the REC indicator clears immediately.
static uint32_t sherlock_camera_stop_recording(void) {
    SherlockMirror *view = mirror;
    if (!activeRecorder || !activeRecorder.active) {
        return sherlock_camera_flags(); // Nothing to stop; not an error.
    }
    activeRecorder.active = NO;
    if (view.movieOutput) [view.movieOutput stopRecording];
    if (view) view.recIndicator.hidden = YES;
    return sherlock_camera_flags();
}

/// Snapshot: open the capture folder in Finder. Main thread only.
static uint32_t sherlock_camera_open_folder(void) {
    uint32_t flags = sherlock_camera_flags();
    NSError *error = nil;
    if (!SherlockEnsureCameraFolder(&error)) {
        NSLog(@"Sherlock camera: folder creation failed: %@", error);
        [mirror report:@"Couldn't create the Sherlock Camera folder."];
        return flags | SherlockCameraFlagRejected;
    }
    if (![[NSWorkspace sharedWorkspace] openURL:SherlockCameraFolderURL()]) {
        NSLog(@"Sherlock camera: could not open the capture folder");
        [mirror report:@"Couldn't open the Sherlock Camera folder."];
        return flags | SherlockCameraFlagRejected;
    }
    return flags;
}

/// Illuminate the user's face using only the display.
static uint32_t sherlock_camera_toggle_light(void) {
    SherlockMirror *view = mirror;
    if (!view) return sherlock_camera_flags() | SherlockCameraFlagRejected;
    BOOL on = !view.lightOn;
    view.lightOn = on;
    view.ringLight.hidden = !on;
    return sherlock_camera_flags();
}

/// Snapshot: hide or restore the native mirror (e.g. while the HTML action
/// panel covers it). Recording and session state are untouched. Main thread
/// only. A missing mirror is a no-op, not an error.
static uint32_t sherlock_camera_conceal(BOOL conceal) {
    if (mirror) mirror.hidden = conceal;
    return sherlock_camera_flags();
}

static uint32_t sherlock_camera_perform(uint32_t action) {
    switch (action) {
        case SherlockCameraActionState:
            return sherlock_camera_flags();
        case SherlockCameraActionPhoto:
            return sherlock_camera_take_photo();
        case SherlockCameraActionStartRecording:
            return sherlock_camera_start_recording();
        case SherlockCameraActionStopRecording:
            return sherlock_camera_stop_recording();
        case SherlockCameraActionOpenFolder:
            return sherlock_camera_open_folder();
        case SherlockCameraActionToggleLight:
            return sherlock_camera_toggle_light();
        case SherlockCameraActionConceal:
            return sherlock_camera_conceal(YES);
        case SherlockCameraActionReveal:
            return sherlock_camera_conceal(NO);
        default:
            return sherlock_camera_flags() | SherlockCameraFlagRejected;
    }
}

uint32_t sherlock_camera_action(uint32_t action) {
    if (NSThread.isMainThread) return sherlock_camera_perform(action);
    // The launcher calls this on the main thread; marshal defensively for any
    // other caller. Never dispatch_sync onto the main queue from the main
    // thread, which the branch above guarantees.
    __block uint32_t flags = SherlockCameraFlagRejected;
    dispatch_sync(dispatch_get_main_queue(), ^{ flags = sherlock_camera_perform(action); });
    return flags;
}

#pragma mark - Preview lifecycle

void sherlock_suspend_camera(void) {
    if (NSThread.isMainThread) [mirror stopPreview];
    else dispatch_async(dispatch_get_main_queue(), ^{ [mirror stopPreview]; });
}

void sherlock_show_camera(NSWindow *window, const double *frame) {
    NSView *host = window.contentView;
    if (!frame || !window.visible || window.alphaValue <= 0 || !host || NSApp.hidden) {
        [mirror stopPreview];
        return;
    }
    NSRect bounds = host.bounds;
    CGFloat top = host.isFlipped ? frame[1] : 1 - frame[1] - frame[3];
    NSRect rect = NSIntersectionRect(bounds, NSMakeRect(
        NSMinX(bounds) + frame[0] * NSWidth(bounds), NSMinY(bounds) + top * NSHeight(bounds),
        frame[2] * NSWidth(bounds), frame[3] * NSHeight(bounds)));
    if (NSIsEmptyRect(rect)) {
        [mirror stopPreview];
        return;
    }
    if (!captureQueue) captureQueue = dispatch_queue_create("sherlock.camera", DISPATCH_QUEUE_SERIAL);
    if (mirror) {
        mirror.frame = rect;
        return;
    }
    mirror = [[SherlockMirror alloc] initWithFrame:rect];
    [host addSubview:mirror positioned:NSWindowAbove relativeTo:nil];
    [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(visibilityChanged:)
        name:NSWindowDidChangeOcclusionStateNotification object:window];
    [NSNotificationCenter.defaultCenter addObserver:mirror selector:@selector(closeForHide:)
        name:NSWindowWillCloseNotification object:window];
    if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo] == AVAuthorizationStatusNotDetermined) {
        __weak SherlockMirror *pendingPreview = mirror;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            (void)granted; // Recheck current authorization on the main queue.
            dispatch_async(dispatch_get_main_queue(), ^{ [pendingPreview startPreview]; });
        }];
    } else {
        [mirror startPreview];
    }
}
