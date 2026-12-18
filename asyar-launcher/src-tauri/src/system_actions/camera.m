#import <AppKit/AppKit.h>
#import <AVFoundation/AVFoundation.h>

@interface SherlockCameraStart : NSObject
@property(atomic) BOOL cancelled;
- (void)run:(AVCaptureSession *)session;
@end

// Keep the preview entirely native. Only the preview layer consumes camera data.
@interface SherlockMirror : NSView
@property(nonatomic, strong) SherlockCameraStart *startup;
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) NSTextField *status;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer *preview;
@end

static SherlockMirror *mirror;
static dispatch_queue_t captureQueue;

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
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(closeForHide:)
        name:NSApplicationWillHideNotification object:NSApp];
    return self;
}

- (void)visibilityChanged:(NSNotification *)note {
    if (!self.window.visible) [self stopPreview];
}
- (void)closeForHide:(NSNotification *)note { [self stopPreview]; }

- (void)stopPreview {
    self.startup.cancelled = YES;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    AVCaptureSession *session = self.session;
    [self removeFromSuperview];
    mirror = nil;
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
    dispatch_async(captureQueue, ^{
        if (startup.cancelled) return;
        AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:nil] : nil;
        if (!input || ![session canAddInput:input]) {
            showCameraStatus(session, unavailable);
            return;
        }
        [session addInput:input];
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
            [mirror.layer addSublayer:mirror.preview];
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
